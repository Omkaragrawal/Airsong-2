/*
|--------------------------------------------------------------------------
| Test runner entry point
|--------------------------------------------------------------------------
|
| Configures Japa with the assert plugin and runs every spec under tests/.
| Functional specs boot a single shared AdonisJS test app on demand, which
| the global teardown hook shuts down when the run finishes.
|
*/

import { assert } from '@japa/assert';
import { configure, processCLIArgs, run } from '@japa/runner';

import { stopTestApp } from '../tests/helpers/test_app.js';

processCLIArgs(process.argv.slice(2));

configure({
  files: ['tests/**/*.spec.ts'],
  plugins: [assert()],
  teardown: [stopTestApp],
});

await run();
