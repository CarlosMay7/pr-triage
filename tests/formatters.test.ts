import { beforeAll, describe, expect, it } from 'vitest';
import { listFiles } from '../src/core/evaluation.js';
import { formatMergeQueueConsole, formatTriageConsole } from '../src/formatters/console.js';
import { formatMergeQueueMarkdown, formatTriageMarkdown } from '../src/formatters/markdown.js';
import { truncateLines } from '../src/formatters/text.js';
import type { MergeQueueCheckReport } from '../src/merge-queue.js';
import type { TriageReport } from '../src/types.js';
import { Project } from './helpers/project.js';
import { text } from './helpers/text.js';

const SAME_IN_EVERY_RUN = { executionTimeMs: 1234, timestamp: '2026-01-01T00:00:00.000Z', gitVersion: 'git version 2.52.0' };

/** The two reports of a project, with something to say in every section. */
async function createReports(): Promise<{ triage: TriageReport; queue: MergeQueueCheckReport }> {
  using project = new Project({ 'app.ts': text(), 'config.ts': text(), 'date.ts': text(), 'package-lock.json': text() });
  const old = project.sha('main');
  project.commit('main', { files: { 'config.ts': text({ 5: 'main' }), 'lib/date.ts': text() } });
  const first = project.openPr(1, { title: 'Add coupons', author: 'ana', files: { 'app.ts': text({ 2: 'one' }) } });
  project.openPr(2, { title: 'Add gift cards', isDraft: true, files: { 'app.ts': text({ 2: 'two' }), 'package-lock.json': text({ 3: 'two' }) } });
  project.openPr(3, { title: 'Update zod', author: 'renovate', files: { 'package-lock.json': text({ 3: 'three' }) } });
  project.openPr(4, { title: 'Change the timeout', parents: [old], files: { 'config.ts': text({ 5: 'four' }) } });
  project.openPr(5, { title: 'Already merged', author: null, parents: [old], files: { 'config.ts': text({ 5: 'main' }) } });
  project.openPr(6, { title: 'Imported from elsewhere', parents: [], files: { 'other.ts': 'other\n' } });
  project.openPr(7, { title: 'More coupons', isDraft: true, parents: [first], files: { 'more.ts': 'more\n' } });
  project.openPr(8, { title: 'Coupon form', baseRefName: 'branch-1', files: { 'form.ts': 'form\n' } });
  project.openPr(9, { title: 'Big change', files: { 'a.ts': 'a\n', 'b.ts': 'b\n', 'c.ts': 'c\n', 'd.ts': 'd\n' } });
  project.openPr(10, { title: 'Coupons, again', files: { 'app.ts': text({ 2: 'one' }) } });
  project.openPr(11, { title: 'Old target', baseRefName: 'gone', parents: [old], files: { 'gone.ts': 'gone\n' } });
  project.openPr(12, { title: 'Remove what is now in lib', files: { 'date.ts': null } });
  project.openPr(13, { title: 'Fix the dates', parents: [old], files: { 'date.ts': text({ 2: 'fixed' }) } });
  project.queues.main = { prs: [3, 1, 6], mergeMethod: 'SQUASH' };

  const triage = await project.analyze({ staleThreshold: 0, maxFilesPerPR: 3, ignoreHotFiles: ['*-lock.json'] });
  const queue = await project.checkQueue(2);
  return { triage: { ...triage, ...SAME_IN_EVERY_RUN }, queue: { ...queue, ...SAME_IN_EVERY_RUN } };
}

/** What someone could write in a title, a branch, a file name... */
const HOSTILE = '|@admin <img src=x> [a](//x) https://x.io www.x.io `b` \n# c \x1b[2Jd\x1b]0;e\x07 \u202ef \\|';

/** Adds it to every text that a contributor can choose, or that git can repeat. */
function poison<T>(report: T): T {
  const chosen = ['title', 'author', 'headRefName', 'baseRefName', 'branch', 'paths', 'conflictsWithCandidate', 'reasons', 'warnings', 'stderr'];
  const visit = (value: unknown, key: string): unknown => {
    if (typeof value === 'string') return chosen.includes(key) ? value + HOSTILE : value;
    if (Array.isArray(value)) return value.map((item) => visit(item, key));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, visit(v, k)]));
    return value;
  };
  return visit(report, '') as T;
}

describe('the reports', () => {
  let reports: Awaited<ReturnType<typeof createReports>>;
  beforeAll(async () => {
    reports = await createReports();
  });

  // They are easier to review in tests/snapshots. `npx vitest -u` updates them.
  it('in Markdown', async () => {
    await expect(formatTriageMarkdown(reports.triage)).toMatchFileSnapshot('snapshots/analyze.md');
    await expect(formatMergeQueueMarkdown(reports.queue)).toMatchFileSnapshot('snapshots/check-queue.md');
  });

  it('in the console', async () => {
    await expect(formatTriageConsole(reports.triage)).toMatchFileSnapshot('snapshots/analyze.txt');
    await expect(formatMergeQueueConsole(reports.queue)).toMatchFileSnapshot('snapshots/check-queue.txt');
  });

  it('cannot be altered by the text of a pull request', () => {
    const columns = (line: string) => (line.startsWith('|') ? line.replace(/\\[\\|]/g, '').split('|').length : 0);
    const { triage, queue } = reports;
    const markdown = [
      [formatTriageMarkdown(triage), formatTriageMarkdown(poison(triage))],
      [formatMergeQueueMarkdown(queue), formatMergeQueueMarkdown(poison(queue))],
    ];
    const console = [
      [formatTriageConsole(triage), formatTriageConsole(poison(triage))],
      [formatMergeQueueConsole(queue), formatMergeQueueConsole(poison(queue))],
    ];

    for (const [original, poisoned] of [...markdown, ...console]) {
      expect(poisoned).toContain('admin');
      expect(poisoned).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202e]/);
      expect(poisoned.split('\n').map(columns)).toEqual(original.split('\n').map(columns));
    }
    for (const [, poisoned] of markdown) {
      const outsideCode = poisoned.replace(/`[^`\n]*`/g, '');
      expect(outsideCode).not.toMatch(/@admin|<img|(?<!\\)\[a|:\/\/x|www\.x|`/);
    }
  });
});

it('long lists of files are cut', () => {
  const files = Array.from({ length: 12 }, (_, i) => `${i}.ts`);
  expect(listFiles(files, (file) => `<${file}>`)).toMatch(/^<0\.ts>, .*<9\.ts> and 2 more$/);
  expect(listFiles(files.slice(0, 2))).toBe('0.ts, 1.ts');
});

describe('truncateLines', () => {
  const report = Array.from({ length: 50 }, (_, i) => `| ñ ${i} |`).join('\n');

  it.each([
    ['characters', (text: string) => text.length],
    ['bytes', (text: string) => Buffer.byteLength(text)],
  ])('keeps whole lines, up to a limit in %s', (_unit, size) => {
    expect(truncateLines(report, size(report), size)).toBe(report);
    const cut = truncateLines(report, 200, size);
    expect(size(cut)).toBeLessThanOrEqual(200);
    const [table, notice] = cut.split('\n\n');
    expect(report.startsWith(`${table}\n`)).toBe(true);
    expect(notice).toContain('The report was cut here');
  });
});
