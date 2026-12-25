import { afterEach, describe, expect, it, vi } from 'vitest';
import { conflictFiles } from '../src/core/evaluation.js';
import { formatTriageConsole } from '../src/formatters/console.js';
import { formatTriageMarkdown } from '../src/formatters/markdown.js';
import type { TriageReport } from '../src/types.js';
import { breakGit } from './helpers/broken-git.js';
import { diagnosticsOf, git, pairResults, Project, trainsOf } from './helpers/project.js';
import { text } from './helpers/text.js';

describe('analyze', () => {
  afterEach(() => void vi.unstubAllEnvs());

  it('diagnoses every PR, the pairs that can interact and the trains', async () => {
    using project = new Project({ 'app.ts': text(), 'config.ts': text(), 'docs.md': text() });
    const old = project.sha('main');
    project.commit('main', { files: { 'config.ts': text({ 5: 'main' }) } });

    project.openPr(1, { files: { 'app.ts': text({ 2: 'one' }) } });
    project.openPr(2, { files: { 'app.ts': text({ 2: 'two' }) } });
    project.openPr(3, { files: { 'app.ts': text({ 9: 'three' }) } });
    project.openPr(4, { parents: [old], files: { 'config.ts': text({ 5: 'four' }) } });
    project.openPr(5, { parents: [old], files: { 'config.ts': text({ 5: 'main' }) } });
    project.openPr(6, { updatedAt: '2026-01-02T00:00:00Z', files: { 'docs.md': text({ 1: 'six' }) } }); // it comes first
    project.openPr(7, { state: 'CLOSED', files: { 'docs.md': text({ 1: 'seven' }) } });

    const report = await project.analyze();
    const main = report.reportsByBase.main;

    const results = main.diagnostics.map((d) => [d.prNumber, d.isNoOp ? 'no-op' : d.baseEvaluation.status]);
    expect(results.sort()).toEqual([[1, 'clean'], [2, 'clean'], [3, 'clean'], [4, 'conflict'], [5, 'no-op'], [6, 'clean']]);
    expect(pairResults(main)).toEqual({ '1-2': 'conflict', '1-3': 'clean', '2-3': 'clean' });
    expect(main.prunedPairCount).toBe(3); // #6 with the other three
    expect(trainsOf(main)).toEqual([[1, 3, 6], [2]]);
    expect(main.mergeTrains[0].touchedFilesCount).toBe(2);
    expect(report).toMatchObject({ repo: 'acme/shop', mergeMethod: 'merge', partial: false, skippedPRs: [], warnings: [] });

    expect(diagnosticsOf(main, 4)).toMatchObject({
      commitsBehindBase: 1,
      commitsAheadOfBase: 1,
      isStale: false,
      baseEvaluation: { conflicts: [{ paths: ['config.ts'], category: 'content' }] },
    });
  });

  it('names the PRs in the conflict messages', async () => {
    using project = new Project({ 'app.ts': text() });
    project.openPr(1, { files: { 'app.ts': null } });
    project.openPr(2, { files: { 'app.ts': text({ 2: 'two' }) } });

    const [pair] = (await project.analyzeMain()).pairMatrix;

    expect(pair).toMatchObject({ evaluation: { conflicts: [{ category: 'modify/delete' }] } });
    expect(JSON.stringify(pair)).toMatch(/deleted in #1 \(branch-1\) and modified in #2 \(branch-2\)/);
  });

  it('finds how the PRs are related', async () => {
    using project = new Project({ 'app.ts': text() });
    const change = { 'app.ts': text({ 2: 'one' }) };
    const first = project.openPr(1, { files: change, updatedAt: '2025-01-01T00:00:00Z' });
    project.openPr(2, { baseRefName: 'branch-1', files: { 'form.ts': 'form\n' } });
    project.openPr(3, { files: change });
    project.openPr(4, { parents: [first], files: { 'more.ts': 'more\n' } });
    // The same branch name in a fork is not the base of #2
    project.openPr(5, { isFromFork: true, headRefName: 'branch-1', files: { 'fork.ts': 'fork\n' } });
    project.openPr(6, { files: change });
    for (const n of [7, 8]) project.openPr(n, { files: {} }); // two that change nothing are not the same work
    project.commit('main', { files: { 'new.ts': 'new\n' } }); // they are behind, so the pairs are merged in both orders

    const all = await project.analyze();
    const onlyStacked = await project.analyze({ baseRefs: ['branch-1'] });

    const related = ({ reportsByBase }: TriageReport, base: string) =>
      reportsByBase[base].diagnostics
        .map((d) => ({
          pr: d.prNumber,
          stackedOn: d.stackedOnPR,
          includes: d.includesCommitsOfPRs,
          same: d.identicalTreePRs,
          subsumedBy: d.subsumedByPRs,
        }))
        .sort((a, b) => a.pr - b.pr);
    const none = { stackedOn: undefined, includes: [], same: [], subsumedBy: [] };
    expect(related(all, 'main')).toEqual([
      { ...none, pr: 1, same: [3, 6], subsumedBy: [4] },
      { ...none, pr: 3, same: [1, 6], subsumedBy: [4] },
      { ...none, pr: 4, includes: [1] },
      { ...none, pr: 5 },
      { ...none, pr: 6, same: [1, 3], subsumedBy: [4] },
      { ...none, pr: 7 },
      { ...none, pr: 8 },
    ]);
    for (const report of [all, onlyStacked]) expect(related(report, 'branch-1')).toEqual([{ ...none, pr: 2, stackedOn: 1 }]);
  });

  it('takes into account how the PRs will be merged', async () => {
    using project = new Project({ 'app.ts': text() });
    const first = project.openPr(1, { files: { 'app.ts': text({ 2: 'one' }) } });
    project.openPr(2, { parents: [first], files: { 'app.ts': text({ 2: 'one and two' }) } });

    // A merge commit keeps the history of #1. A squash replaces it with a new commit that #2 does not know.
    expect(pairResults(await project.analyzeMain({ mergeMethod: 'merge' }))).toEqual({ '1-2': 'clean' });
    expect(pairResults(await project.analyzeMain({ mergeMethod: 'squash' }))).toEqual({ '1-2': 'conflict' });
    const rebase = await project.analyze({ mergeMethod: 'rebase' });
    expect(pairResults(rebase.reportsByBase.main)).toEqual({ '1-2': 'clean' });
    expect(rebase.warnings).toEqual([expect.stringContaining('Rebase is checked as a merge')]);
  });

  it('leaves out of a train the PR that only conflicts with several others together', async () => {
    using project = new Project({ 'old/a.ts': text(), 'old/b.ts': text({ 1: 'b' }) });
    // #1 and #2 empty the directory between them: for Git it was renamed, and #3 adds a file to it
    project.openPr(1, { rename: { 'old/a.ts': 'new/a.ts' } });
    project.openPr(2, { rename: { 'old/b.ts': 'new/b.ts' } });
    project.openPr(3, { files: { 'old/c.ts': 'c\n' } });

    const report = await project.analyzeMain();

    expect(Object.values(pairResults(report))).not.toContain('conflict');
    expect(trainsOf(report)).toEqual([[1, 2], [3]]);
  });

  it('says when a conflict depends on the order, and puts the PRs of a train in the good one', async () => {
    using project = new Project({ 'helper.ts': text() });
    const old = project.sha('main');
    project.commit('main', { files: { 'lib/helper.ts': text() } });
    // After #1, Git thinks that the file was moved to lib/, and takes the change of #2 there
    project.openPr(1, { parents: [old], files: { 'helper.ts': null } });
    const second = project.openPr(2, { parents: [old], files: { 'helper.ts': text({ 2: 'two' }) } });

    const report = await project.analyzeMain();

    expect(report.pairMatrix).toMatchObject([{ prA: 2, prB: 1, evaluation: { status: 'conflict' }, onlyInThisOrder: true }]);
    expect(trainsOf(report)).toEqual([[1, 2]]);
    if (process.platform === 'win32') return;

    // When git fails with the other order, it is not known whether the conflict depends on it
    breakGit(project.dir, `"${project.sha('main')} "*) ;; *" ${second}"*) kill -9 $$ ;;`);
    const incomplete = await project.analyzeMain();
    expect(incomplete.pairMatrix).toEqual([{ prA: 2, prB: 1, evaluation: expect.objectContaining({ status: 'conflict' }) }]);
    expect(incomplete.skippedPRs.map((skipped) => skipped.prNumber)).toEqual([1, 2]);
  });

  it('compares the old PRs with the files that the newer ones add', async () => {
    using project = new Project({ 'legacy.ts': 'legacy code\n', 'src/ui/a.ts': text() });
    const old = project.sha('main');
    project.commit('main', { files: { 'legacy.ts': null, 'src/api/b.ts': 'b\n' } });
    // They conflict only when the newer one lands first: for Git, #3 renames the file that #1 deletes, and #4 adds
    // a file to the directory that #2 renames
    project.openPr(1, { parents: [old], files: { 'legacy.ts': null, 'cleanup.md': 'done\n' } });
    project.openPr(2, { parents: [old], rename: { src: 'lib' } });
    project.openPr(3, { files: { 'modern.ts': 'legacy code\n' } });
    project.openPr(4, { files: { 'src/c.ts': 'c\n' } });

    const results = pairResults(await project.analyzeMain());

    expect(results).toEqual({ '1-2': 'clean', '3-1': 'conflict', '1-4': 'clean', '4-2': 'conflict' });
  });

  it('compares with the branches as they are on GitHub, not in the clone', async () => {
    using project = new Project({ 'app.ts': text() });
    project.openPr(1, { files: { 'app.ts': text({ 2: 'one' }) } });
    git(project.clone, 'tag', 'main'); // git prefers a tag over a branch with the same name
    const current = project.commit('main', { files: { 'app.ts': text({ 2: 'main' }) } });

    const report = await project.analyzeMain();

    expect(report.baseSha).toBe(current);
    expect(diagnosticsOf(report, 1).baseEvaluation.status).toBe('conflict');
  });

  it('uses the current head when a PR was force-pushed after GitHub answered', async () => {
    using project = new Project({ 'app.ts': text() });
    const current = project.openPr(1, { files: { 'app.ts': text({ 2: 'one' }) } });
    project.openPr(2, { files: { 'other.ts': 'two\n' } });
    project.commit('main', { files: { 'new.ts': 'new\n' } });
    project.pullRequests[0].headSha = 'f'.repeat(40);

    const report = await project.analyzeMain();

    expect(diagnosticsOf(report, 1)).toMatchObject({ headSha: current, baseEvaluation: { status: 'clean' } });
  });

  it('analyses each base branch, and keeps going when one is missing', async () => {
    using project = new Project({ 'app.ts': text() });
    project.commit('next', { parents: [project.sha('main')], files: { 'next.ts': 'next\n' } });
    project.openPr(1, { files: { 'one.ts': 'one\n' } });
    project.openPr(2, { baseRefName: 'next', files: { 'two.ts': 'two\n' } });
    project.openPr(3, { baseRefName: 'next', files: { 'three.ts': 'three\n' } });
    project.openPr(4, { baseRefName: 'gone', parents: [project.sha('main')], files: { 'four.ts': 'four\n' } });

    const all = await project.analyze();
    expect(Object.keys(all.reportsByBase)).toEqual(['next', 'main']); // the one with most PRs first
    expect(all).toMatchObject({ partial: true, skippedPRs: [{ prNumber: 4, reason: 'base_not_found' }] });
    expect(all.warnings).toEqual([expect.stringContaining('"gone" does not exist')]);

    const some = await project.analyze({ baseRefs: ['main', 'typo'] });
    expect(Object.keys(some.reportsByBase)).toEqual(['main']);
    expect(some.warnings).toEqual(['No open pull requests target "typo".']);
  });

  it('keeps drafts out of the trains', async () => {
    using project = new Project({ 'app.ts': text() });
    project.openPr(1, { files: { 'one.ts': 'one\n' } });
    project.openPr(2, { isDraft: true, files: { 'two.ts': 'two\n' } });

    const report = await project.analyzeMain();

    expect(diagnosticsOf(report, 2)).toMatchObject({ isDraft: true, baseEvaluation: { status: 'clean' } });
    expect(trainsOf(report)).toEqual([[1]]);
  });

  it('marks as stale the PRs with more commits behind than the threshold', async () => {
    using project = new Project({ 'app.ts': text() });
    project.openPr(1, { files: { 'one.ts': 'one\n' } });
    project.commit('main', { files: { 'a.ts': 'a\n' } });
    project.openPr(2, { files: { 'two.ts': 'two\n' } });
    project.commit('main', { files: { 'b.ts': 'b\n' } });

    const report = await project.analyzeMain({ staleThreshold: 1 });

    expect(report.diagnostics.map((d) => [d.prNumber, d.commitsBehindBase, d.isStale]).sort()).toEqual([[1, 2, true], [2, 1, false]]);
  });

  it('does not compare PRs with too many files, and says so', async () => {
    using project = new Project({ 'app.ts': text() });
    project.openPr(1, { files: { 'app.ts': text({ 2: 'one' }), 'extra.ts': 'extra\n' } });
    project.openPr(2, { files: { 'app.ts': text({ 2: 'two' }) } });
    project.openPr(3, { files: { 'app.ts': text({ 9: 'three' }) } });

    const report = await project.analyzeMain({ maxFilesPerPR: 1 });

    expect(pairResults(report)).toEqual({ '2-3': 'clean' });
    expect(report).toMatchObject({ partial: true, skippedPRs: [{ prNumber: 1, reason: 'mega_pr' }] });
    expect(trainsOf(report)).toEqual([[1, 3], [2]]); // the trains do merge it, so they are right
  });

  it('lists apart the conflicts that are only in ignored files', async () => {
    using project = new Project({ 'web/package-lock.json': text(), 'app.ts': text() });
    project.openPr(1, { files: { 'web/package-lock.json': text({ 2: 'one' }), 'app.ts': text({ 2: 'one' }) } });
    project.openPr(2, { files: { 'web/package-lock.json': text({ 2: 'two' }) } });
    project.openPr(3, { files: { 'web/package-lock.json': text({ 2: 'three' }), 'app.ts': text({ 2: 'three' }) } });

    const report = await project.analyzeMain({ ignoreHotFiles: ['package-lock.json'] });

    // They are still conflicts: whoever merges these PRs has to solve them
    expect(pairResults(report)).toEqual({ '1-2': 'conflict', '1-3': 'conflict', '2-3': 'conflict' });
    const ignored = report.pairMatrix.filter((pair) => pair.onlyIgnoredFiles);
    expect(ignored.map((p) => `${p.prA}-${p.prB}`)).toEqual(['1-2', '2-3']);
    expect(trainsOf(report)).toEqual([[1], [2], [3]]);
  });

  it('does not hide a real conflict that only happens in the other order', async () => {
    using project = new Project({ 'helper.ts': text(), 'package-lock.json': text() });
    const old = project.sha('main');
    project.commit('main', { files: { 'lib/helper.ts': text() } });
    // Both change the lockfile. Besides, #1 cannot delete the file after #2 has changed it
    project.openPr(1, { parents: [old], files: { 'helper.ts': null, 'package-lock.json': text({ 2: 'one' }) } });
    project.openPr(2, { parents: [old], files: { 'helper.ts': text({ 2: 'two' }), 'package-lock.json': text({ 2: 'two' }) } });

    const { pairMatrix } = await project.analyzeMain({ ignoreHotFiles: ['package-lock.json'] });

    expect(pairMatrix).toEqual([{ prA: 2, prB: 1, evaluation: expect.objectContaining({ status: 'conflict' }) }]);
    expect(conflictFiles(pairMatrix[0].evaluation).sort()).toEqual(['helper.ts', 'package-lock.json']);
  });

  it('reports a branch without common history, and nothing else is affected', async () => {
    using project = new Project({ 'app.ts': text() });
    project.openPr(1, { parents: [], files: { 'orphan.ts': 'orphan\n' } });
    project.openPr(2, { files: { 'two.ts': 'two\n' } });

    const report = await project.analyzeMain();

    expect(diagnosticsOf(report, 1).baseEvaluation).toMatchObject({ status: 'error', reason: 'unrelated_histories' });
    expect(diagnosticsOf(report, 2).baseEvaluation.status).toBe('clean');
    expect(report.partial).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('says what is missing when git fails', async () => {
    using project = new Project({ 'app.ts': text() });
    project.openPr(1, { files: { 'app.ts': text({ 2: 'one' }) } });
    const second = project.openPr(2, { files: { 'app.ts': text({ 9: 'two' }) } });
    const third = project.openPr(3, { files: { 'three.ts': 'three\n' } });
    const fourth = project.openPr(4, { files: { 'four.ts': 'four\n' } });
    project.commit('main', { files: { 'new.ts': 'new\n' } }); // so both orders are tried, and #1 after #2 is clean
    // It crashes with #3, with #2 after #1, and with #4 when it is added to a train
    const afterOthers = `"${project.sha('main')} "*) ;; *" ${second}"*|*" ${fourth}"*) kill -9 $$ ;;`;
    breakGit(project.dir, `*" ${third}"*) kill -9 $$ ;; ${afterOthers}`);

    const report = await project.analyze();

    expect(pairResults(report.reportsByBase.main)).toEqual({ '1-2': 'error' });
    expect(trainsOf(report.reportsByBase.main)).toEqual([[1], [2], [4]]);
    expect(report).toMatchObject({ partial: true, skippedPRs: [3, 1, 2, 4].map((prNumber) => ({ prNumber, reason: 'evaluation_error' })) });
    for (const shown of [formatTriageConsole(report), formatTriageMarkdown(report)]) {
      expect(shown).toMatch(/#1 (vs|and) #2 could not be compared: git failed: git merge-tree ended early \(SIGKILL\)/);
    }
  });

  it('says that nothing was evaluated when there is no time', async () => {
    using project = new Project({ 'app.ts': text() });
    project.openPr(1, { files: { 'one.ts': 'one\n' } });

    const report = await project.analyze({ timeBudgetMs: 0 });

    expect(report).toMatchObject({ partial: true, skippedPRs: [{ prNumber: 1, reason: 'timeout' }] });
    expect(diagnosticsOf(report.reportsByBase.main, 1).baseEvaluation.status).toBe('timeout');
    expect(trainsOf(report.reportsByBase.main)).toEqual([]);
  });

  it('works when there are no pull requests', async () => {
    using project = new Project({ 'app.ts': text() });
    expect(await project.analyze()).toMatchObject({ reportsByBase: {}, partial: false });
  });
});
