/**
 * Titles, branch and file names are written by anyone who can open a pull request, so they are cleaned for the
 * place where they are shown.
 */

const TERMINAL_SEQUENCES = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b\[[0-?]*[ -/]*[@-~]/g;
const CONTROL_CHARACTERS = /[\x00-\x1f\x7f-\x9f]+/g;
/** Characters that cannot be seen or that change the direction of the text. */
const INVISIBLE_CHARACTERS = /[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;

/** For terminals and logs. */
export function plain(text: string): string {
  return text
    .replace(TERMINAL_SEQUENCES, '')
    .replace(CONTROL_CHARACTERS, ' ')
    .replace(INVISIBLE_CHARACTERS, '')
    .trim();
}

/**
 * For Markdown text: no HTML, links, formatting, table breaks or @mentions. References like #1 still work.
 * GitHub also makes links of the plain URLs, unless something invisible breaks them.
 */
export function markdown(text: string): string {
  return plain(text)
    .replace(/[\\`[\]*_~|]/g, '\\$&')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/@|:(?=\/\/)|www(?=\.)/gi, '$&\u200b');
}

/** A Markdown code span, safe inside tables. HTML and mentions do nothing in it. */
export function code(text: string): string {
  return `\`${plain(text).replace(/`/g, "'").replace(/[\\|]/g, '\\$&')}\``;
}

export function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

/** Keeps the whole lines that fit in `limit`, measured with `size`. */
export function truncateLines(
  text: string,
  limit: number,
  size: (text: string) => number = (value) => value.length
): string {
  if (size(text) <= limit) return text;
  const notice = '\n\n> ⚠️ The report was cut here to fit the size limit.';
  let left = limit - size(notice);
  const kept: string[] = [];
  for (const line of text.split('\n')) {
    left -= size(line) + 1;
    if (left < 0) break;
    kept.push(line);
  }
  return kept.join('\n') + notice;
}
