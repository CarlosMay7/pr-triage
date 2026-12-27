#!/usr/bin/env node
import { EXIT_CODES, main } from './main.js';

function fail(err: Error): void {
  process.stderr.write(`Error: ${err.message}\n`);
  process.exitCode = EXIT_CODES.error;
}

process.stdout.on('error', (err: NodeJS.ErrnoException) => {
  // Not an error when the reader closes the pipe, as `| head` does
  if (err.code !== 'EPIPE') fail(err);
  process.exit();
});

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (err) {
  fail(err as Error);
}
