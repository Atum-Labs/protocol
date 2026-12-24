// The entry the packages' scripts/check-publishable.mjs shims share, so their one
// flag is parsed in one place.
import { parseArgs } from 'node:util';
import { checkPublishable } from './check.mjs';
import { loadConfig } from './config.mjs';

export const SHIM_USAGE = 'usage: node scripts/check-publishable.mjs [--skip-consumer]';

/**
 * Runs `check` for a package shim and returns the exit code: 0 publishable, 1 not,
 * 2 a usage error. `extraCheck` runs even when the guard fails, so one run reports
 * every failure.
 *
 * @param {object} opts
 * @param {string} opts.pkgRoot
 * @param {string[]} [opts.args] command-line arguments after the script path
 * @param {() => boolean | Promise<boolean>} [opts.extraCheck] a package's own check
 * @returns {Promise<0 | 1 | 2>}
 */
export async function runCheckShim({
  pkgRoot,
  args = process.argv.slice(2),
  extraCheck,
  check = checkPublishable,
  error = console.error,
}) {
  let flags;
  try {
    ({ values: flags } = parseArgs({ args, options: { 'skip-consumer': { type: 'boolean' } } }));
  } catch (e) {
    error(`${e.message}\n${SHIM_USAGE}`);
    return 2;
  }
  const cfg = await loadConfig(pkgRoot);
  const ok = check({
    pkgRoot,
    consumer: cfg.consumer,
    requiredFiles: cfg.requiredFiles,
    skipConsumer: flags['skip-consumer'] === true,
  });
  const extraOk = extraCheck ? await extraCheck() : true;
  return ok && extraOk ? 0 : 1;
}
