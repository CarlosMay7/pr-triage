import { parseRepoSlug, type RepoSlug } from './github/repository.js';
import type { MergeMethod } from './types.js';

/** Readers for the options of the CLI and the Action, which arrive as text. `name` is only for the errors. */

export const MERGE_METHODS: readonly MergeMethod[] = ['merge', 'squash', 'rebase'];

export function readInteger(name: string, value: string | undefined, min: number): number | undefined {
  if (value === undefined) return undefined;
  const number = Number(value);
  if (!/^\s*\d+\s*$/.test(value) || !Number.isSafeInteger(number) || number < min) {
    throw new Error(`Invalid ${name}: "${value}" (expected an integer >= ${min})`);
  }
  return number;
}

export function readChoice<T extends string>(
  name: string,
  value: string | undefined,
  choices: readonly T[]
): T | undefined {
  if (value === undefined) return undefined;
  const choice = choices.find((option) => option === value.trim().toLowerCase());
  if (!choice) throw new Error(`Invalid ${name}: "${value}" (expected ${choices.join(', ')})`);
  return choice;
}

/** Items separated by commas or line breaks, without repetitions. */
export function readList(...values: string[]): string[] {
  const items = values.flatMap((value) => value.split(/[,\r\n]+/)).map((item) => item.trim());
  return [...new Set(items.filter(Boolean))];
}

export function readRepo(name: string, value: string): RepoSlug {
  const slug = parseRepoSlug(value);
  if (!slug) throw new Error(`Invalid ${name}: "${value}" (expected owner/name)`);
  return slug;
}
