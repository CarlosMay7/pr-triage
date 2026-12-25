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
  /** Paths involved. There are several when files or directories were renamed. */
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
  prNumber: number;
  title: string;
  /** Null when the account was deleted (@ghost). */
  author: string | null;
  headRefName: string;
  headSha: string;
  baseRefName: string;
  isDraft: boolean;
  /** Its branch is in another repository. */
  isFromFork: boolean;
}

export interface PRDiagnostics extends PullRequestRef {
  /** The PR merged into its base branch. */
  baseEvaluation: MergeEvaluation;
  /** Merging it changes nothing. */
  isNoOp: boolean;
  /** The PR whose branch is this PR's base. */
  stackedOnPR?: number;
  /** PRs whose commits are all in this one. */
  includesCommitsOfPRs: number[];
  /** PRs after which this one changes nothing. */
  subsumedByPRs: number[];
  /** PRs that give exactly the same result. */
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
  /** Not compared with all the others, left out of the trains, or without some of its labels. */
  | 'time_budget_exceeded'
  /** It changes more files than the maximum, so it was not compared with the others. */
  | 'mega_pr'
  | 'base_not_found';

export type PairStatus =
  | {
      state: 'evaluated';
      evaluation: MergeEvaluation;
      /** The conflict disappears if `prB` lands first. */
      onlyInThisOrder?: true;
      /** Every conflicting file matches `ignoreHotFiles`. */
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
  /** True when something could not be evaluated: `skippedPRs` says what. */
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
  /** True when something could not be evaluated: `skippedPRs` says what. */
  partial: boolean;
  skippedPRs: SkippedPr[];
  /** Things the reader should know before trusting the report. */
  warnings: string[];
  reportsByBase: Record<string, BaseBranchReport>;
}
