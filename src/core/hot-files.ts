/**
 * Compiles glob patterns into one matcher. `*` and `?` stay inside a directory, `**` crosses them, and a
 * pattern without `/` matches the file name in any directory.
 */
export function compileHotFiles(patterns: readonly string[]): (file: string) => boolean {
  const matchers = patterns.map((pattern) => {
    const source = pattern
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*\*\/|\*\*|\*|\?/g, (glob) => ({ '**/': '(?:.*/)?', '**': '.*', '*': '[^/]*', '?': '[^/]' })[glob]!);
    return new RegExp(pattern.includes('/') ? `^${source}$` : `(?:^|/)${source}$`);
  });
  return (file) => matchers.some((matcher) => matcher.test(file));
}
