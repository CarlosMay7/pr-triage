import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { parseMergeTreeBlock } from '../../src/core/binary-parser.js';
import type { MergeEvaluation } from '../../src/types.js';
import { Project } from '../helpers/project.js';
import { text } from '../helpers/text.js';

function parseAll(output: Buffer): MergeEvaluation[] {
  const evaluations: MergeEvaluation[] = [];
  let block = parseMergeTreeBlock(output);
  while (block) {
    evaluations.push(block.evaluation);
    block = parseMergeTreeBlock(output, block.end);
  }
  return evaluations;
}

/** Real output of git for the merge of two versions of the same files. */
function mergeOutput(base: Project, sides: Array<Parameters<Project['commit']>[1]>): Buffer {
  const commits = sides.map((side, i) => base.commit(`side-${i}`, { parents: [base.sha('main')], ...side }));
  const args = ['-c', 'merge.directoryRenames=conflict', 'merge-tree', '--write-tree', '--stdin', '-z'];
  return execFileSync('git', args, { cwd: base.origin, input: `${commits.join(' ')}\n` });
}

describe('parseMergeTreeBlock', () => {
  it.each([
    ['content', ['app.ts'], { files: { 'app.ts': text({ 2: 'a' }) } }, { files: { 'app.ts': text({ 2: 'b' }) } }],
    ['content', ['new.ts'], { files: { 'new.ts': 'a\n' } }, { files: { 'new.ts': 'b\n' } }],
    ['modify/delete', ['app.ts'], { files: { 'app.ts': null } }, { files: { 'app.ts': text({ 2: 'b' }) } }],
    ['rename/rename', ['app.ts', 'a.ts', 'b.ts'], { rename: { 'app.ts': 'a.ts' } }, { rename: { 'app.ts': 'b.ts' } }],
    ['rename/delete', ['a.ts', 'app.ts'], { rename: { 'app.ts': 'a.ts' } }, { files: { 'app.ts': null } }],
    ['binary', ['logo.png'], { files: { 'logo.png': 'a\0' } }, { files: { 'logo.png': 'b\0' } }],
    ['file/directory', ['lib'], { files: { lib: 'file\n' } }, { files: { 'lib/a.ts': 'a\n' } }],
    ['file_location', ['new/b.ts', 'old/b.ts'], { rename: { old: 'new' } }, { files: { 'old/b.ts': 'b\n' } }],
  ] as const)('reads a %s conflict in %j', (category, paths, ours, theirs) => {
    using project = new Project({ 'app.ts': text(), 'logo.png': '\0', 'old/a.ts': text({ 1: 'old' }) });

    const [evaluation] = parseAll(mergeOutput(project, [ours, theirs]));

    const conflicts = evaluation.status === 'conflict' ? evaluation.conflicts : [];
    expect(conflicts.map((c) => [c.category, c.paths])).toContainEqual([category, paths]);
    expect(conflicts.every((c) => c.rawType.startsWith('CONFLICT'))).toBe(true); // no "Auto-merging"
  });

  // Printed by Git 2.43 for a conflict in a submodule: there is advice after the last message, without its own field
  const submodule = ['0', '4b825dc642cb6eb9a060e54bf8d69288fbee4904', `160000 ${'a'.repeat(40)} 1\tvendor/lib`, '', '1',
    'vendor/lib', 'CONFLICT (submodule)', 'CONFLICT (submodule): Merge conflict in vendor/lib\n',
    'Recursive merging with submodules currently only supports trivial cases.\n - come back to superproject and run:\n\n'];

  it('reads a submodule conflict, with the advice that Git 2.39 to 2.44 adds', () => {
    const output = Buffer.from([...submodule, '1', 'f'.repeat(40), '', ''].join('\0'));
    const conflict = { paths: ['vendor/lib'], category: 'submodule' };
    expect(parseAll(output)).toMatchObject([{ status: 'conflict', conflicts: [conflict] }, { status: 'clean' }]);
  });

  it('waits for the rest of a record that has not fully arrived', () => {
    using project = new Project({ 'app.ts': text() });
    const real = mergeOutput(project, [{ files: { 'app.ts': text({ 2: 'ñ' }) } }, { files: { 'app.ts': text({ 2: 'b' }) } }]);
    for (const output of [real, Buffer.from([...submodule, ''].join('\0'))]) {
      expect(parseMergeTreeBlock(output)?.end).toBe(output.length);
      for (let length = 0; length < output.length; length++) {
        const part = parseMergeTreeBlock(output.subarray(0, length));
        expect(part, `${length} of ${output.length} bytes`).toBeNull();
      }
    }
  });

  it('rejects what is not the output of merge-tree', () => {
    expect(() => parseMergeTreeBlock(Buffer.from('surprise\0'))).toThrow('Unexpected output from git merge-tree: "surprise"');
  });
});
