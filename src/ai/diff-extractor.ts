import { assertValidGitRef } from '../core/batch-merge.js';
import type { GitRunner } from '../core/git-runner.js';

export const DEFAULT_MAX_DIFF_BYTES = 32 * 1024;
export const DEFAULT_MAX_DIFF_LINES = 1000;
export const DEFAULT_MAX_FILES = 50;
export const DEFAULT_UNIFIED_CONTEXT = 3;
export const DEFAULT_MAX_BLOB_BYTES = 256 * 1024;

const OID_HEX_REGEX = /^[0-9a-f]{40,64}$/i;
const ZERO_OID_REGEX = /^0+$/;
const HUNK_HEADER_REGEX = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const PATHSPEC_BATCH_SIZE = 25;

export type DiffFileStatus = 'A' | 'M' | 'D' | 'T' | 'unknown';

export interface LineRange {
  start: number;
  end: number;
}

export interface DiffHunkRange {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  newRange: LineRange | null;
  oldRange: LineRange | null;
  truncated?: boolean;
}

export interface DiffFileMetadata {
  path: string;
  status: DiffFileStatus;
  oldMode: string;
  newMode: string;
  oldOid: string;
  newOid: string;
  isBinary: boolean;
  includedInDiff: boolean;
  skippedReason?: 'max_files' | 'blob_too_large' | 'budget_exceeded' | 'binary';
}

export interface ExtractedDiff {
  baseTreeOid: string;
  targetTreeOid: string;
  files: DiffFileMetadata[];
  includedFiles: string[];
  diff: string;
  totalBytes: number;
  totalLines: number;
  truncated: boolean;
  hunksByFile: Record<string, DiffHunkRange[]>;
}

export interface ConflictPairDiff {
  baseTreeOid: string;
  prATreeOid: string;
  prBTreeOid: string;
  diffA: ExtractedDiff;
  diffB: ExtractedDiff;
  truncated: boolean;
}

export interface ExtractDiffOptions {
  maxDiffBytes?: number;
  maxDiffLines?: number;
  maxFiles?: number;
  maxBlobBytes?: number;
  unifiedContext?: number;
  timeoutMs?: number;
}

interface RawTreeChange {
  oldMode: string;
  newMode: string;
  oldOid: string;
  newOid: string;
  status: DiffFileStatus;
  path: string;
}

/**
 * Validates that a value is a safe, full SHA-1/SHA-256 hex OID.
 */
export function assertValidTreeOid(oid: string, fieldName: string): void {
  assertValidGitRef(oid, fieldName);
  if (!OID_HEX_REGEX.test(oid)) {
    throw new Error(`Invalid tree OID in ${fieldName}: "${oid}" (expected 40-64 hex characters)`);
  }
}

/**
 * Normalizes a repository-relative path without stripping real `a/` or `b/` directories.
 */
export function normalizeRepoPath(filePath: string): string {
  let normalized = filePath.replace(/\\/g, '/').trim();
  while (normalized.startsWith('./')) {
    normalized = normalized.slice(2);
  }
  return normalized;
}

/**
 * Normalizes a diff header or finding path, stripping a single leading `a/` or `b/` diff prefix.
 */
export function normalizeDiffPath(filePath: string): string {
  const normalized = normalizeRepoPath(filePath);
  if (normalized.startsWith('a/') || normalized.startsWith('b/')) {
    return normalized.slice(2);
  }
  return normalized;
}

function stripExpectedPrefix(pathToken: string, prefix: 'a/' | 'b/'): string {
  const untabbed = pathToken.replace(/\t.*$/, '');
  const normalized = untabbed.replace(/\\/g, '/');
  return normalized.startsWith(prefix) ? normalized.slice(prefix.length) : normalizeRepoPath(normalized);
}

function normalizeStatus(rawStatus: string): DiffFileStatus {
  const code = rawStatus.charAt(0).toUpperCase();
  if (code === 'A' || code === 'M' || code === 'D' || code === 'T') {
    return code;
  }
  return 'unknown';
}

function parseRawDiffTreeZ(stdout: string): RawTreeChange[] {
  if (!stdout) return [];
  const tokens = stdout.split('\0');
  const changes: RawTreeChange[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const header = tokens[i];
    if (!header) continue;
    if (!header.startsWith(':')) continue;

    const match = header.match(/^:(\d+)\s+(\d+)\s+([0-9a-f]+)\s+([0-9a-f]+)\s+(\S+)$/i);
    if (!match) continue;

    const filePath = tokens[i + 1];
    if (filePath === undefined) break;
    i += 1;

    changes.push({
      oldMode: match[1],
      newMode: match[2],
      oldOid: match[3],
      newOid: match[4],
      status: normalizeStatus(match[5]),
      path: normalizeRawPath(filePath),
    });
  }

  return changes;
}

function normalizeRawPath(filePath: string): string {
  return filePath.replace(/\\/g, '/');
}

function toPositiveInt(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${name} must be a positive finite number, got ${value}`);
  }
  return Math.floor(value);
}

function toNonNegativeInt(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`${name} must be a non-negative finite number, got ${value}`);
  }
  return Math.floor(value);
}

interface ActiveHunk {
  file: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  seenOldLines: number;
  seenNewLines: number;
}

function finalizeHunk(target: Record<string, DiffHunkRange[]>, hunk: ActiveHunk): void {
  const newTruncated = hunk.newCount > 0 && hunk.seenNewLines < hunk.newCount;
  const oldTruncated = hunk.oldCount > 0 && hunk.seenOldLines < hunk.oldCount;
  const truncated = newTruncated || oldTruncated;

  const effectiveNewCount = hunk.newCount > 0 ? Math.min(hunk.newCount, hunk.seenNewLines) : 0;
  const effectiveOldCount = hunk.oldCount > 0 ? Math.min(hunk.oldCount, hunk.seenOldLines) : 0;

  const record: DiffHunkRange = {
    oldStart: hunk.oldStart,
    oldCount: hunk.oldCount,
    newStart: hunk.newStart,
    newCount: hunk.newCount,
    newRange:
      hunk.newCount > 0 && effectiveNewCount > 0
        ? { start: hunk.newStart, end: hunk.newStart + effectiveNewCount - 1 }
        : null,
    oldRange:
      hunk.oldCount > 0 && effectiveOldCount > 0
        ? { start: hunk.oldStart, end: hunk.oldStart + effectiveOldCount - 1 }
        : null,
  };
  if (truncated) {
    record.truncated = true;
  }

  const list = target[hunk.file] ?? [];
  list.push(record);
  target[hunk.file] = list;
}

/**
 * Parses unified diff text into per-file hunk ranges.
 * If the diff was truncated mid-hunk, ranges are capped to the actually emitted lines
 * so findings referencing unseen lines cannot pass verification.
 */
export function parseUnifiedDiffHunks(diffText: string): Record<string, DiffHunkRange[]> {
  const result: Record<string, DiffHunkRange[]> = Object.create(null) as Record<
    string,
    DiffHunkRange[]
  >;
  if (!diffText) return result;

  const lines = diffText.split('\n');
  let currentFile: string | null = null;
  let pendingOldFile: string | null = null;
  let activeHunk: ActiveHunk | null = null;

  const flushHunk = () => {
    if (activeHunk) {
      finalizeHunk(result, activeHunk);
      activeHunk = null;
    }
  };

  for (const rawLine of lines) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;

    if (line.startsWith('diff --git ')) {
      flushHunk();
      currentFile = null;
      pendingOldFile = null;
      continue;
    }

    if (activeHunk === null) {
      if (line.startsWith('--- ')) {
        const pathToken = line.slice(4);
        pendingOldFile = pathToken === '/dev/null' ? null : stripExpectedPrefix(pathToken, 'a/');
        continue;
      }
      if (line.startsWith('+++ ')) {
        const pathToken = line.slice(4);
        if (pathToken === '/dev/null') {
          currentFile = pendingOldFile;
        } else {
          currentFile = stripExpectedPrefix(pathToken, 'b/');
        }
        continue;
      }
    }

    const hunkMatch = line.match(HUNK_HEADER_REGEX);
    if (hunkMatch && currentFile) {
      flushHunk();
      const oldStart = Number.parseInt(hunkMatch[1], 10);
      const oldCount = hunkMatch[2] !== undefined ? Number.parseInt(hunkMatch[2], 10) : 1;
      const newStart = Number.parseInt(hunkMatch[3], 10);
      const newCount = hunkMatch[4] !== undefined ? Number.parseInt(hunkMatch[4], 10) : 1;
      activeHunk = {
        file: currentFile,
        oldStart,
        oldCount,
        newStart,
        newCount,
        seenOldLines: 0,
        seenNewLines: 0,
      };
      continue;
    }

    if (activeHunk) {
      if (line.startsWith('+')) {
        activeHunk.seenNewLines += 1;
      } else if (line.startsWith('-')) {
        activeHunk.seenOldLines += 1;
      } else if (line.startsWith(' ')) {
        activeHunk.seenOldLines += 1;
        activeHunk.seenNewLines += 1;
      } else if (line.startsWith('\\')) {
        // "\ No newline at end of file" does not advance line counters
      } else if (line === '') {
        // Trailing newline artifact at end of diff chunk
      }
    }
  }

  flushHunk();
  return result;
}

async function fetchBlobSizes(
  runner: GitRunner,
  oids: string[],
  timeoutMs?: number
): Promise<Map<string, number>> {
  const sizes = new Map<string, number>();
  const uniqueOids = Array.from(new Set(oids.filter((oid) => !ZERO_OID_REGEX.test(oid))));
  if (uniqueOids.length === 0) return sizes;

  const res = await runner.exec(['cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'], {
    stdin: `${uniqueOids.join('\n')}\n`,
    timeout: timeoutMs,
  });

  if (res.exitCode !== 0) {
    return sizes;
  }

  for (const rawLine of res.stdout.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(/\s+/);
    if (parts.length !== 3) continue;
    const [oid, type, sizeStr] = parts;
    if (type !== 'blob') continue;
    const size = Number.parseInt(sizeStr, 10);
    if (Number.isFinite(size) && size >= 0) {
      sizes.set(oid, size);
    }
  }

  return sizes;
}

function isRegularFileMode(mode: string): boolean {
  return mode === '100644' || mode === '100755';
}

function sliceUtf8ToBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;

  let end = maxBytes;
  // Walk back while pointing at a UTF-8 continuation byte (10xxxxxx)
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end).toString('utf8');
}

function appendBoundedLines(
  source: string,
  state: { chunks: string[]; totalBytes: number; totalLines: number; truncated: boolean },
  maxDiffBytes: number,
  maxDiffLines: number
): boolean {
  if (!source) return false;
  const lines = source.split('\n');
  // Avoid counting a phantom trailing empty line caused by a final '\n'
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }

  for (const line of lines) {
    if (state.totalLines >= maxDiffLines) {
      state.truncated = true;
      return true;
    }

    const withNewline = `${line}\n`;
    const lineBytes = Buffer.byteLength(withNewline, 'utf8');

    if (state.totalBytes + lineBytes > maxDiffBytes) {
      const remainingBytes = maxDiffBytes - state.totalBytes;
      if (state.totalBytes === 0 && remainingBytes > 0) {
        const sliced = sliceUtf8ToBytes(line, remainingBytes);
        if (sliced.length > 0) {
          state.chunks.push(sliced);
          state.totalBytes += Buffer.byteLength(sliced, 'utf8');
          state.totalLines += 1;
        }
      }
      state.truncated = true;
      return true;
    }

    state.chunks.push(withNewline);
    state.totalBytes += lineBytes;
    state.totalLines += 1;
  }

  return false;
}

function extractBinaryFileSet(diffText: string): Set<string> {
  const binaries = new Set<string>();
  const regex = /^Binary files (?:a\/(.+?)|\/dev\/null) and (?:b\/(.+?)|\/dev\/null) differ$/gm;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(diffText)) !== null) {
    const filePath = match[2] ?? match[1];
    if (filePath) {
      binaries.add(normalizeRawPath(filePath));
    }
  }
  return binaries;
}

function parseIncludedFilePaths(diffText: string): Set<string> {
  const included = new Set<string>();
  const lines = diffText.split('\n');
  let pendingOld: string | null = null;
  let seenHeader = false;

  for (const rawLine of lines) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line.startsWith('diff --git ')) {
      pendingOld = null;
      seenHeader = true;
      continue;
    }
    if (!seenHeader) continue;

    if (line.startsWith('--- ')) {
      const token = line.slice(4);
      pendingOld = token === '/dev/null' ? null : stripExpectedPrefix(token, 'a/');
      continue;
    }
    if (line.startsWith('+++ ')) {
      const token = line.slice(4);
      const resolved = token === '/dev/null' ? pendingOld : stripExpectedPrefix(token, 'b/');
      if (resolved) included.add(resolved);
      seenHeader = false;
      continue;
    }
    const binMatch = line.match(/^Binary files (?:a\/(.+?)|\/dev\/null) and (?:b\/(.+?)|\/dev\/null) differ$/);
    if (binMatch) {
      const resolved = binMatch[2] ?? binMatch[1];
      if (resolved) included.add(normalizeRawPath(resolved));
      seenHeader = false;
    }
  }

  return included;
}

/**
 * Extracts a bounded unified diff between two Git tree OIDs using `git diff-tree`.
 * Validates OIDs strictly, checks blob sizes before rendering patches to avoid
 * unbounded memory usage, and enforces byte, line, and file caps.
 */
export async function extractBoundedDiff(
  runner: GitRunner,
  baseTreeOid: string,
  targetTreeOid: string,
  options?: ExtractDiffOptions
): Promise<ExtractedDiff> {
  assertValidTreeOid(baseTreeOid, 'baseTreeOid');
  assertValidTreeOid(targetTreeOid, 'targetTreeOid');

  const maxDiffBytes = toPositiveInt(options?.maxDiffBytes, DEFAULT_MAX_DIFF_BYTES, 'maxDiffBytes');
  const maxDiffLines = toPositiveInt(options?.maxDiffLines, DEFAULT_MAX_DIFF_LINES, 'maxDiffLines');
  const maxFiles = toPositiveInt(options?.maxFiles, DEFAULT_MAX_FILES, 'maxFiles');
  const maxBlobBytes = toPositiveInt(
    options?.maxBlobBytes,
    Math.max(DEFAULT_MAX_BLOB_BYTES, maxDiffBytes * 4),
    'maxBlobBytes'
  );
  const unifiedContext = toNonNegativeInt(
    options?.unifiedContext,
    DEFAULT_UNIFIED_CONTEXT,
    'unifiedContext'
  );
  const timeoutMs = options?.timeoutMs;

  if (baseTreeOid.toLowerCase() === targetTreeOid.toLowerCase()) {
    return {
      baseTreeOid,
      targetTreeOid,
      files: [],
      includedFiles: [],
      diff: '',
      totalBytes: 0,
      totalLines: 0,
      truncated: false,
      hunksByFile: Object.create(null) as Record<string, DiffHunkRange[]>,
    };
  }

  // Step 1: Collect full changed file metadata without patch bodies.
  const rawRes = await runner.exec(
    ['-c', 'core.quotepath=false', 'diff-tree', '-r', '--raw', '-z', '--no-renames', baseTreeOid, targetTreeOid],
    { timeout: timeoutMs }
  );

  if (rawRes.exitCode !== 0) {
    throw new Error(
      `git diff-tree --raw failed (exit ${rawRes.exitCode}): ${rawRes.stderr.trim()}`
    );
  }

  const rawChanges = parseRawDiffTreeZ(rawRes.stdout);
  if (rawChanges.length === 0) {
    return {
      baseTreeOid,
      targetTreeOid,
      files: [],
      includedFiles: [],
      diff: '',
      totalBytes: 0,
      totalLines: 0,
      truncated: false,
      hunksByFile: Object.create(null) as Record<string, DiffHunkRange[]>,
    };
  }

  // Step 2: Check blob sizes for candidate regular files before spawning `-p`.
  const candidateOids: string[] = [];
  for (let i = 0; i < Math.min(rawChanges.length, maxFiles); i++) {
    const ch = rawChanges[i];
    if (isRegularFileMode(ch.oldMode) && !ZERO_OID_REGEX.test(ch.oldOid)) {
      candidateOids.push(ch.oldOid);
    }
    if (isRegularFileMode(ch.newMode) && !ZERO_OID_REGEX.test(ch.newOid)) {
      candidateOids.push(ch.newOid);
    }
  }
  const blobSizes = await fetchBlobSizes(runner, candidateOids, timeoutMs);

  let truncated = rawChanges.length > maxFiles;
  const files: DiffFileMetadata[] = [];
  const pathsToDiff: string[] = [];

  for (let i = 0; i < rawChanges.length; i++) {
    const ch = rawChanges[i];
    const meta: DiffFileMetadata = {
      path: ch.path,
      status: ch.status,
      oldMode: ch.oldMode,
      newMode: ch.newMode,
      oldOid: ch.oldOid,
      newOid: ch.newOid,
      isBinary: false,
      includedInDiff: false,
    };

    if (i >= maxFiles) {
      meta.skippedReason = 'max_files';
      files.push(meta);
      continue;
    }

    const oldSize = blobSizes.get(ch.oldOid) ?? 0;
    const newSize = blobSizes.get(ch.newOid) ?? 0;
    if (oldSize > maxBlobBytes || newSize > maxBlobBytes) {
      meta.skippedReason = 'blob_too_large';
      truncated = true;
      files.push(meta);
      continue;
    }

    pathsToDiff.push(ch.path);
    files.push(meta);
  }

  // Step 3: Fetch unified patches in bounded pathspec batches.
  const state = {
    chunks: [] as string[],
    totalBytes: 0,
    totalLines: 0,
    truncated,
  };

  const baseDiffArgs = [
    '-c',
    'core.quotepath=false',
    'diff-tree',
    '-r',
    '-p',
    `--unified=${unifiedContext}`,
    '--no-color',
    '--no-ext-diff',
    '--no-textconv',
    '--no-renames',
    '--src-prefix=a/',
    '--dst-prefix=b/',
    baseTreeOid,
    targetTreeOid,
  ];

  const allBinaryPaths = new Set<string>();

  if (pathsToDiff.length > 0) {
    // Batch pathspecs to avoid Windows ENAMETOOLONG and stop early once budget is hit.
    for (let i = 0; i < pathsToDiff.length; i += PATHSPEC_BATCH_SIZE) {
      if (state.totalBytes >= maxDiffBytes || state.totalLines >= maxDiffLines) {
        state.truncated = true;
        break;
      }

      const batch = pathsToDiff.slice(i, i + PATHSPEC_BATCH_SIZE).map((p) => `:(literal)${p}`);
      const patchRes = await runner.exec([...baseDiffArgs, '--', ...batch], {
        timeout: timeoutMs,
      });

      if (patchRes.exitCode !== 0) {
        throw new Error(
          `git diff-tree -p failed (exit ${patchRes.exitCode}): ${patchRes.stderr.trim()}`
        );
      }

      for (const binPath of extractBinaryFileSet(patchRes.stdout)) {
        allBinaryPaths.add(binPath);
      }

      const hitCap = appendBoundedLines(patchRes.stdout, state, maxDiffBytes, maxDiffLines);
      if (hitCap) {
        break;
      }
    }
  }

  const diff = state.chunks.join('');
  const hunksByFile = parseUnifiedDiffHunks(diff);
  const includedSet = parseIncludedFilePaths(diff);
  const includedFiles: string[] = [];

  for (const meta of files) {
    if (allBinaryPaths.has(meta.path)) {
      meta.isBinary = true;
    }
    if (includedSet.has(meta.path)) {
      meta.includedInDiff = true;
      includedFiles.push(meta.path);
    } else if (!meta.skippedReason) {
      meta.skippedReason = meta.isBinary ? 'binary' : 'budget_exceeded';
    }
  }

  return {
    baseTreeOid,
    targetTreeOid,
    files,
    includedFiles,
    diff,
    totalBytes: state.totalBytes,
    totalLines: state.totalLines,
    truncated: state.truncated,
    hunksByFile,
  };
}

/**
 * Extracts bounded diffs for both sides of a cross-PR conflict relative to the common base tree,
 * splitting the configured byte and line budgets evenly between PR A and PR B.
 */
export async function extractConflictPairDiff(
  runner: GitRunner,
  baseTreeOid: string,
  prATreeOid: string,
  prBTreeOid: string,
  options?: ExtractDiffOptions
): Promise<ConflictPairDiff> {
  const maxDiffBytes = toPositiveInt(options?.maxDiffBytes, DEFAULT_MAX_DIFF_BYTES, 'maxDiffBytes');
  const maxDiffLines = toPositiveInt(options?.maxDiffLines, DEFAULT_MAX_DIFF_LINES, 'maxDiffLines');
  const halfBytes = Math.max(1, Math.floor(maxDiffBytes / 2));
  const halfLines = Math.max(1, Math.floor(maxDiffLines / 2));

  const perPrOptions: ExtractDiffOptions = {
    ...options,
    maxDiffBytes: halfBytes,
    maxDiffLines: halfLines,
  };

  const [diffA, diffB] = await Promise.all([
    extractBoundedDiff(runner, baseTreeOid, prATreeOid, perPrOptions),
    extractBoundedDiff(runner, baseTreeOid, prBTreeOid, perPrOptions),
  ]);

  return {
    baseTreeOid,
    prATreeOid,
    prBTreeOid,
    diffA,
    diffB,
    truncated: diffA.truncated || diffB.truncated,
  };
}
