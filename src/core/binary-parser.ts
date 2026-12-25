import type { ConflictCategory, ConflictDetail, MergeEvaluation } from '../types.js';

/** Type strings of merge-ort.c (Git 2.40 to 2.52). */
const CATEGORY_BY_TYPE = new Map<string, ConflictCategory>([
  ['CONFLICT (contents)', 'content'],
  ['CONFLICT (binary)', 'binary'],
  ['CONFLICT (distinct modes)', 'mode'],
  ['CONFLICT (modify/delete)', 'modify/delete'],
  ['CONFLICT (file/directory)', 'file/directory'],
  ['CONFLICT (rename/rename)', 'rename/rename'],
  ['CONFLICT (rename/delete)', 'rename/delete'],
  ['CONFLICT (rename involved in collision)', 'rename_collision'],
  ['CONFLICT (directory rename suggested)', 'file_location'],
  ['CONFLICT (file in way of directory rename)', 'directory_rename'],
  ['CONFLICT(directory rename collision)', 'directory_rename'],
  ['CONFLICT(directory rename unclear split)', 'directory_rename'],
]);

export function categorizeConflict(rawType: string): ConflictCategory {
  return CATEGORY_BY_TYPE.get(rawType) ?? (rawType.startsWith('CONFLICT (submodule') ? 'submodule' : 'unknown');
}

/** When a file and a directory collide, Git reports the file as `path~<commit>`; the reader wants `path`. */
const COLLISION_SUFFIX = /~[0-9a-f]{40}(?:[0-9a-f]{24})?(?:_\d+)?$/;

/**
 * Parses one record of `git merge-tree --write-tree --stdin -z`:
 *
 *   clean:    '1' NUL <tree> NUL NUL
 *   conflict: '0' NUL <tree> NUL
 *             (<mode> SP <oid> SP <stage> TAB <path> NUL)* NUL
 *             (<path count> NUL (<path> NUL)+ <type> NUL <message> NUL)* NUL
 *
 * Returns null when the record has not fully arrived, and throws when the output is not merge-tree's.
 */
export function parseMergeTreeBlock(
  buffer: Buffer,
  start = 0
): { evaluation: Extract<MergeEvaluation, { treeOid: string }>; end: number } | null {
  let offset = start;
  const field = (): string | undefined => {
    const end = buffer.indexOf(0, offset);
    if (end === -1) return undefined;
    const value = buffer.toString('utf8', offset, end);
    offset = end + 1;
    return value;
  };

  const status = field();
  if (status === undefined) return null;
  if (status !== '1' && status !== '0') {
    throw new Error(`Unexpected output from git merge-tree: "${status.slice(0, 80)}"`);
  }
  const treeOid = field();
  if (treeOid === undefined) return null;

  if (status === '1') {
    if (field() === undefined) return null;
    return { evaluation: { status: 'clean', treeOid }, end: offset };
  }

  let entry = field();
  while (entry) entry = field();
  if (entry === undefined) return null;

  const conflicts: ConflictDetail[] = [];
  for (;;) {
    const count = field();
    if (count === undefined) return null;
    // Empty ends the record. So does text: Git 2.40-2.44 prints its submodule advice right before the end.
    if (!/^\d+$/.test(count)) break;

    const values: string[] = [];
    for (let i = 0; i < Number(count) + 2; i++) {
      const value = field();
      if (value === undefined) return null;
      values.push(value);
    }
    const message = values.pop()!.trim();
    const rawType = values.pop()!;
    // The other types ("Auto-merging", "Fast forwarding submodule"...) are informational
    if (!rawType.startsWith('CONFLICT')) continue;
    conflicts.push({
      paths: [...new Set(values.map((p) => p.replace(COLLISION_SUFFIX, '')))],
      rawType,
      category: categorizeConflict(rawType),
      message,
    });
  }

  return { evaluation: { status: 'conflict', treeOid, conflicts }, end: offset };
}
