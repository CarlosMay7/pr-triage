/** How GitHub will land the PRs. It decides whether a PR stacked on another one conflicts. */
export type MergeMethod = 'merge' | 'squash' | 'rebase';

export type ConflictCategory =
  | 'content'
  | 'binary'
  | 'mode'
  | 'modify/delete'
  | 'file/directory'
  | 'rename/rename'
  | 'rename/delete'
  | 'rename_collision'
  | 'file_location'
  | 'directory_rename'
  | 'submodule'
  | 'unknown';

export interface ConflictDetail {
  /** Paths involved (1 to 3, for renames and file location conflicts). */
  paths: string[];
  /** Conflict type exactly as Git prints it, e.g. 'CONFLICT (contents)'. */
  rawType: string;
  category: ConflictCategory;
  message: string;
}

export type MergeEvaluation =
  | { status: 'clean'; treeOid: string }
  | { status: 'conflict'; treeOid: string; conflicts: ConflictDetail[] }
  | {
      status: 'error';
      reason: 'unrelated_histories' | 'missing_objects' | 'git_fatal';
      stderr: string;
    }
  | { status: 'timeout' };

export interface PullRequestRef {
  number: number;
  title: string;
  /** Null when the account was deleted (@ghost). */
  author: string | null;
  /** 'owner/repo' the branch lives in, to tell apart equal branch names across forks. */
  headRepo: string;
  headRefName: string;
  headSha: string;
  baseRefName: string;
  draft: boolean;
  updatedAt: string;
}

export interface PRDiagnostics {
  prNumber: number;
  title: string;
  author: string | null;
  headRepo: string;
  headRefName: string;
  baseRefName: string;
  headSha: string;
  isDraft: boolean;
  baseEvaluation: MergeEvaluation;
  /** Merging it changes nothing. */
  isNoOp: boolean;
  /** The PR whose branch is this PR's base. */
  stackedOnPR?: number;
  includesCommitsOfPRs: number[];
  subsumedByPRs: number[];
  identicalTreePRs: number[];
  /** Null when there was no time to count them. */
  commitsBehindBase: number | null;
  commitsAheadOfBase: number | null;
  /** More commits behind the base than the stale threshold. */
  isStale: boolean;
}

/** Why a PR was not analysed completely. */
export type SkipReason =
  /** Merging it into the base took too long. */
  | 'timeout'
  /** Git failed when merging it, alone or with another PR. */
  | 'evaluation_error'
  /** Not compared with all the others, or left out of the trains. */
  | 'time_budget_exceeded'
  /** It changes more files than the maximum, so it was not compared with the others. */
  | 'mega_pr'
  | 'base_not_found';

export type PairStatus =
  | {
      state: 'evaluated';
      evaluation: MergeEvaluation;
      /** Set when every conflicting file matches `ignoreHotFiles`. */
      onlyIgnoredFiles?: true;
    }
  | { state: 'skipped'; reason: 'time_budget_exceeded' | 'mega_pr' };

/** `prB` merged after `prA` has landed on the base. */
export interface PairRecord {
  prA: number;
  prB: number;
  status: PairStatus;
}

export interface MergeTrainCandidate {
  /** Deterministic hash of orderedPrNumbers, e.g. 'train-a1b2c3d4'. */
  groupId: string;
  /** Merged one after another in this order without conflicts. */
  orderedPrNumbers: number[];
  combinedTreeOid: string;
  touchedFilesCount: number;
}

export interface SkippedPr {
  prNumber: number;
  reason: SkipReason;
}

export interface BaseBranchReport {
  baseRefName: string;
  baseSha: string;
  baseTreeOid: string;
  diagnostics: PRDiagnostics[];
  /** Pairs that could interact. Pairs that cannot are only counted in `prunedPairCount`. */
  pairMatrix: PairRecord[];
  prunedPairCount: number;
  mergeTrains: MergeTrainCandidate[];
  /** True when something could not be evaluated; `skippedPRs` says what. */
  partial: boolean;
  skippedPRs: SkippedPr[];
}

export interface TriageReport {
  repo: string;
  toolVersion: string;
  timestamp: string;
  gitVersion: string;
  effectiveGitConfig: Record<string, string>;
  mergeMethod: MergeMethod;
  executionTimeMs: number;
  partial: boolean;
  skippedPRs: SkippedPr[];
  /** Things the reader should know before trusting the report. */
  warnings: string[];
  reportsByBase: Record<string, BaseBranchReport>;
}
