import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { BaseBranchReport, MergeEvaluation, MergeMethod } from '../src/types.js';
import { git, Project, trainsOf } from './helpers/project.js';
import { text } from './helpers/text.js';

/** Pull requests that touch the same things in every way that Git handles differently. */
function createProject(): Project {
  const project = new Project({
    'app.ts': text(),
    'config.ts': text({ 1: 'config' }),
    'logo.png': Buffer.from([0, 1, 2, 3]),
    'cart/a.ts': text({ 1: 'cart a' }),
    'cart/b.ts': text({ 1: 'cart b' }),
    'tools/run': 'run\n',
    'legacy.ts': 'legacy code\n',
  });
  const old = project.sha('main');
  // `main` renames a file after some of the PRs were created
  project.commit('main', { rename: { 'config.ts': 'settings.ts' }, files: { 'README.md': 'readme\n' } });
  const main = project.sha('main');
  const open = (number: number, changes: Parameters<Project['openPr']>[1]) => project.openPr(number, changes);

  const first = open(1, { files: { 'app.ts': text({ 2: 'one' }) } });
  open(2, { files: { 'app.ts': text({ 2: 'two' }) } });
  open(3, { files: { 'app.ts': text({ 9: 'three' }) } });
  open(4, { files: { 'app.ts': null } });
  open(5, { parents: [first], files: { 'app.ts': text({ 2: 'one and five' }) } });
  open(6, { parents: [old], files: { 'config.ts': text({ 1: 'config', 5: 'old' }) } });
  open(7, { files: { 'settings.ts': text({ 1: 'config', 5: 'new' }) } });
  open(22, { files: { 'settings.ts': text({ 1: 'config', 9: 'new' }) } });
  open(8, { rename: { cart: 'basket' } });
  open(9, { files: { 'cart/new.ts': 'new\n' } });
  open(10, { files: { 'cart/a.ts': text({ 1: 'cart a', 8: 'changed' }) } });
  open(11, { rename: { 'cart/a.ts': 'checkout/a.ts' } });
  open(12, { files: { 'tools/run': null, 'tools/run/main.ts': 'now a directory\n' } });
  open(13, { files: { 'tools/run': 'run faster\n' } });
  open(14, { files: { 'logo.png': Buffer.from([0, 1, 2, 14]) } });
  open(15, { files: { 'logo.png': Buffer.from([0, 1, 2, 15]) } });
  open(16, { files: { 'docs/guía 1.md': 'one\n' } });
  open(17, { files: { 'docs/guía 1.md': 'another\n' } });
  // #21 and `main` delete the same file, and #20 adds one like it: for Git, #20 renames the file that #21 deletes
  project.commit('main', { files: { 'legacy.ts': null } });
  open(20, { files: { 'modern.ts': 'legacy code\n' } });
  open(21, { parents: [main], files: { 'legacy.ts': null, 'cleanup.md': 'done\n' } });
  // Two branches merged into each other have two merge bases
  const side = project.commit('side', { parents: [old], files: { 'side.ts': text() } });
  project.commit('main', { parents: [project.sha('main'), side], files: { 'side.ts': text() } });
  const merged = { rename: { 'config.ts': 'settings.ts' }, files: { 'README.md': 'readme\n' } };
  const crossed = project.commit('crossed', { ...merged, parents: [side, main] });
  open(18, { parents: [crossed], files: { 'side.ts': text({ 3: 'crossed' }) } });
  open(19, { files: { 'side.ts': text({ 3: 'changed' }) } });
  return project;
}

interface Merged {
  commit: string;
  tree: string;
}

/** Merges PRs with the commands that a person would use. */
class RealMerges {
  private readonly dir: string;

  constructor(
    project: Project,
    private readonly heads: Map<number, string>,
    private readonly method: MergeMethod
  ) {
    this.dir = path.join(project.dir, 'real');
    git(project.dir, 'clone', '-q', project.origin, this.dir);
    git(this.dir, 'fetch', '-q', 'origin', '+refs/pull/*/head:refs/pr/*');
    git(this.dir, 'config', 'user.name', 'Dev');
    git(this.dir, 'config', 'user.email', 'dev@example.com');
  }

  /** Merges a PR into a commit. Returns null when there is a conflict. */
  public merge(onto: string, prNumber: number): Merged | null {
    git(this.dir, 'checkout', '-q', '--detach', onto);
    const head = this.heads.get(prNumber)!;
    try {
      if (this.method === 'squash') {
        git(this.dir, 'merge', '--squash', '-q', head);
        git(this.dir, 'commit', '-q', '--allow-empty', '-m', `#${prNumber}`);
      } else {
        git(this.dir, 'merge', '--no-ff', '-q', '-m', `#${prNumber}`, head);
      }
    } catch {
      git(this.dir, 'reset', '-q', '--hard');
      git(this.dir, 'clean', '-ffdq');
      return null;
    }
    const [commit, tree] = git(this.dir, 'rev-parse', 'HEAD', 'HEAD^{tree}').split('\n');
    return { commit, tree };
  }
}

/** Repeats with real merges everything that the report says, and returns how many pairs there were of each kind. */
function compareWithReality(project: Project, report: BaseBranchReport, method: MergeMethod) {
  const real = new RealMerges(project, new Map(report.diagnostics.map((d) => [d.prNumber, d.headSha])), method);
  const treeOf = (evaluation: MergeEvaluation) => (evaluation.status === 'clean' ? evaluation.treeOid : undefined);

  const landed = new Map<number, Merged>();
  for (const { prNumber, baseEvaluation } of [...report.diagnostics].sort((a, b) => a.prNumber - b.prNumber)) {
    const merged = real.merge(report.baseSha, prNumber);
    expect(merged?.tree, `#${prNumber}`).toBe(treeOf(baseEvaluation));
    if (merged) landed.set(prNumber, merged);
  }

  const count = { conflict: 0, clean: 0, pruned: 0 };
  const pairs = new Map(report.pairMatrix.map((pair) => [`${pair.prA}-${pair.prB}`, pair.status]));
  for (const [prA, { commit }] of landed) {
    for (const prB of landed.keys()) {
      if (prB <= prA) continue;
      const merged = real.merge(commit, prB);
      const status = pairs.get(`${prA}-${prB}`);
      if (!status) {
        expect(merged, `#${prA} and #${prB} conflict, but they were not compared`).not.toBeNull();
        count.pruned += 1;
      } else if (status.state === 'evaluated') {
        expect(merged?.tree, `#${prA} and #${prB}`).toBe(treeOf(status.evaluation));
        count[merged ? 'clean' : 'conflict'] += 1;
      }
    }
  }

  for (const { orderedPrNumbers, combinedTreeOid } of report.mergeTrains) {
    const base: Merged | null = { commit: report.baseSha, tree: report.baseTreeOid };
    const last = orderedPrNumbers.reduce<Merged | null>((tip, prNumber) => tip && real.merge(tip.commit, prNumber), base);
    expect(last?.tree, `train ${orderedPrNumbers.join()}`).toBe(combinedTreeOid);
  }
  expect(trainsOf(report).flat().sort((a, b) => a - b)).toEqual([...landed.keys()]);
  return count;
}

// Nothing here depends on the system, and starting hundreds of processes takes a minute in Windows
describe.skipIf(process.platform === 'win32')('the results are the same as with real merges', () => {
  it('for every PR, pair and train', { timeout: 120_000 }, async () => {
    using project = createProject();
    const report = await project.analyzeMain();

    const count = compareWithReality(project, report, 'merge');

    expect(count.pruned).toBe(report.prunedPairCount);
    expect(Math.min(...Object.values(count)), JSON.stringify(count)).toBeGreaterThan(5);
  });

  it('with squash, where the history of the PRs is lost', async () => {
    using project = createProject();
    project.pullRequests.splice(7); // the first ones are enough: some are stacked, or older than a rename
    const report = await project.analyzeMain({ mergeMethod: 'squash' });

    expect(compareWithReality(project, report, 'squash').conflict).toBeGreaterThan(5);
  });
});
