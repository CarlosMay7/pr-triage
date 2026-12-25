import { expect, it } from 'vitest';
import { compileHotFiles } from '../../src/core/hot-files.js';

it.each([
  ['package-lock.json', ['package-lock.json', 'web/package-lock.json'], ['package-lock.json.bak', 'my-package-lock.json']],
  ['*.lock', ['yarn.lock', 'web/yarn.lock'], ['yarn.lock/x', 'yarnlock']],
  ['web/*.lock', ['web/yarn.lock'], ['yarn.lock', 'web/a/yarn.lock']],
  ['dist/**', ['dist/a.js', 'dist/a/b.js'], ['src/dist/a.js', 'dist']],
  ['**/snapshots/*.md', ['snapshots/a.md', 'a/b/snapshots/c.md'], ['snapshots/a/b.md']],
  ['v?.(a+b)', ['v1.(a+b)'], ['v1.aab', 'v10.(a+b)']],
])('%s', (pattern, matching, different) => {
  const isHot = compileHotFiles(['other', pattern]);
  expect(matching.filter((file) => !isHot(file))).toEqual([]);
  expect(different.filter(isHot)).toEqual([]);
});
