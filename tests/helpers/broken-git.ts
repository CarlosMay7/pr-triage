import * as fs from 'node:fs';
import * as path from 'node:path';
import { vi } from 'vitest';

/**
 * Puts first in the PATH a git that runs other things instead of some merges. `cases` are the ones of a shell
 * `case` that compares the lines `<ours> <theirs>`. It is a shell script, so it does not work on Windows.
 * Undo it with `vi.unstubAllEnvs()`.
 */
export function breakGit(dir: string, cases: string): void {
  const bin = fs.mkdtempSync(path.join(dir, 'bin-'));
  const realPath = process.env.PATH;
  const script = `#!/bin/sh
export PATH='${realPath}'
[ "$1" = merge-tree ] || exec git "$@"
input=$(cat)
case "$input" in ${cases} esac
printf '%s\\n' "$input" | git "$@"
`;
  fs.writeFileSync(path.join(bin, 'git'), script, { mode: 0o755 });
  vi.stubEnv('PATH', `${bin}:${realPath}`);
}
