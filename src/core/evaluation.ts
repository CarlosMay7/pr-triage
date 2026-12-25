import type { MergeEvaluation } from '../types.js';

/** Files in conflict, without repetitions. Empty when there is no conflict. */
export function conflictFiles(evaluation: MergeEvaluation): string[] {
  return evaluation.status === 'conflict' ? [...new Set(evaluation.conflicts.flatMap((c) => c.paths))] : [];
}

const MAX_FILES_LISTED = 10;

/** Joins file names, without letting a huge pull request fill the report. */
export function listFiles(files: string[], format: (file: string) => string = (file) => file): string {
  const listed = files.slice(0, MAX_FILES_LISTED).map(format).join(', ');
  return files.length > MAX_FILES_LISTED ? `${listed} and ${files.length - MAX_FILES_LISTED} more` : listed;
}

/** True when there is no answer, so nothing should be concluded from it. */
export function isInconclusive(evaluation: MergeEvaluation): boolean {
  // Unrelated histories are an answer: GitHub refuses to merge them too
  return (
    evaluation.status === 'timeout' ||
    (evaluation.status === 'error' && evaluation.reason !== 'unrelated_histories')
  );
}

/** Why the merge has no result. Undefined when it has one. */
export function describeFailure(evaluation: MergeEvaluation): string | undefined {
  if (evaluation.status === 'timeout') return 'it took too long';
  if (evaluation.status !== 'error') return undefined;
  switch (evaluation.reason) {
    case 'unrelated_histories':
      return 'the branches share no history';
    case 'missing_objects':
      return `part of the history could not be read: ${evaluation.stderr.trim().split('\n')[0]}`;
    case 'git_fatal':
      return `git failed: ${evaluation.stderr.trim().split('\n').at(-1)}`;
  }
}
