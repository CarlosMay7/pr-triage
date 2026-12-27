/** Ten lines of text, with some of them changed: `text({ 3: 'changed' })`. */
export function text(changes: Record<number, string> = {}): string {
  return Array.from({ length: 10 }, (_, i) => `${changes[i + 1] ?? `line ${i + 1}`}\n`).join('');
}
