import { command, runAction } from './main.js';

try {
  process.exitCode = await runAction();
} catch (err) {
  process.stdout.write(`${command('error', (err as Error).message)}\n`);
  process.exitCode = 2;
}
