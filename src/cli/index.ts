#!/usr/bin/env node
import { EXIT_CODES, main } from './main.js';

process.stdout.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code !== 'EPIPE') throw err;
  process.exit(); // the reader closed the pipe, as `| head` does
});

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (err) {
  process.stderr.write(`Error: ${(err as Error).message}\n`);
  process.exitCode = EXIT_CODES.error;
}
