import { it } from 'vitest';
import { appendFileSync } from 'node:fs';
import { BatchMergeCoordinator } from '../src/core/batch-merge.js';
import { GitSandbox } from '../src/core/git-sandbox.js';
import { Project } from './helpers/project.js';
import { text } from './helpers/text.js';

it('diagnose', { timeout: 100_000 }, async () => {
  using project = new Project({ 'app.ts': text() });
  const conflicting = project.commit('conflicting', { parents: [project.sha('main')], files: { 'app.ts': text({ 2: 'a' }) } });
  const clean = project.commit('clean', { parents: [project.sha('main')], files: { 'new.ts': 'new\n' } });
  const base = project.commit('main', { files: { 'app.ts': text({ 2: 'b' }) } });
  const end = Date.now() + 60_000;
  let merges = 0;
  const errors: Record<string, number> = {};
  for (let round = 0; Date.now() < end; round++) {
    merges += 8;
    const sandbox = new GitSandbox(project.origin);
    const tasks = Array.from({ length: 8 }, (_, i) => ({ id: `${i}`, ours: base, theirs: i % 2 ? conflicting : clean }));
    for (const r of (await new BatchMergeCoordinator({ sandbox, concurrency: 4 }).evaluateBatch(tasks)).values()) {
      const key = r.status === 'error' ? `${r.reason}: ${r.stderr.replace(/pr-triage-\w+/g, 'TMP').replace(/[0-9a-f]{38,40}/g, 'OID')}` : r.status;
      errors[key] = (errors[key] ?? 0) + 1;
    }
    sandbox.dispose();
  }
  appendFileSync(process.env.DIAG_OUT!, `${merges} merges ${JSON.stringify(errors, null, 1)}\n`);
});
