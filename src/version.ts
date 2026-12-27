import * as fs from 'node:fs';

export function readToolVersion(): string {
  const packageJson = fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8');
  return (JSON.parse(packageJson) as { version: string }).version;
}
