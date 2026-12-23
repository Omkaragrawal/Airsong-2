/*
|--------------------------------------------------------------------------
| Test runner entry point
|--------------------------------------------------------------------------
|
| Configures Japa with the assert plugin and runs every spec under tests/.
| The unit stores have no HTTP or container dependencies, so the runner stays
| standalone and does not boot the AdonisJS application.
|
*/

import { assert } from '@japa/assert';
import { configure, processCLIArgs, run } from '@japa/runner';

processCLIArgs(process.argv.slice(2));

configure({
  files: ['tests/**/*.spec.ts'],
  plugins: [assert()],
});

await run();
