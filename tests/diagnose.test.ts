import { it } from 'vitest';
import { appendFileSync } from 'node:fs';
import { BatchMergeCoordinator } from '../src/core/batch-merge.js';
import { GitSandbox } from '../src/core/git-sandbox.js';
import { Project } from './helpers/project.js';
import { text } from './helpers/text.js';

it('diagnose', { timeout: 100_000 }, async () => {
  using project = new Project({ 'app.ts': text() });
  const conflicting = project.commit('conflicting', { parents: [project.sha('main')], files: { 'app.ts': text({ 2: 'a' }) } });
  const base = project.commit('main', { files: { 'app.ts': text({ 2: 'b' }) } });
  const errors: Record<string, number> = {};
  for (let round = 0; round < 12; round++) {
    const sandbox = new GitSandbox(project.origin);
    const tasks = Array.from({ length: 40 }, (_, i) => ({ id: `${i}`, ours: base, theirs: conflicting }));
    for (const r of (await new BatchMergeCoordinator({ sandbox, concurrency: 4 }).evaluateBatch(tasks)).values()) {
      const key = r.status === 'error' ? `${r.reason}: ${r.stderr.replace(/pr-triage-\w+/g, 'TMP').replace(/[0-9a-f]{38,40}/g, 'OID')}` : r.status;
      errors[key] = (errors[key] ?? 0) + 1;
    }
    sandbox.dispose();
  }
  appendFileSync(process.env.DIAG_OUT!, `${JSON.stringify(errors, null, 1)}\n`);
});
