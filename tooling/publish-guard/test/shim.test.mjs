// runCheckShim, the entry the packages' scripts/check-publishable.mjs share, and the
// shims themselves.
import { describe, it, expect, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runCheckShim, SHIM_USAGE } from '../src/shim.mjs';
import { runClientShim } from '../../../schemas/apis/payment-gateway/v1/bindings/typescript/client/scripts/check-publishable.mjs';
import { loadHosts } from '../../../schemas/scripts/hosts.mjs';
import { tempDir, writeFile, cleanupAll } from './helpers.mjs';

afterAll(cleanupAll);

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const SHIMS = [
  'schemas/apis/payment-gateway/v1/bindings/typescript/client/scripts/check-publishable.mjs',
  'schemas/apis/payment-gateway/v1/bindings/typescript/mppx-atum-escrow/scripts/check-publishable.mjs',
  'schemas/apis/x402/v1/bindings/x402-atum-escrow/scripts/check-publishable.mjs',
];
const CONSUMER = { moduleFormat: 'cjs', typeCheckLabel: 'test', imports: { '.': ['thing'] } };

function configured() {
  const root = tempDir();
  writeFile(
    root,
    'publish-guard.config.mjs',
    `export default ${JSON.stringify({ displayName: 'x', externalDepsNote: 'x', consumer: CONSUMER, requiredFiles: ['LICENSE'] })};\n`,
  );
  return root;
}

/** A fake checkPublishable that records what it was called with. */
function recordingCheck(result = true) {
  const calls = [];
  return { calls, check: (opts) => (calls.push(opts), result) };
}

describe('runCheckShim', () => {
  it('passes --skip-consumer and the package config to the guard', async () => {
    const pkgRoot = configured();
    const { calls, check } = recordingCheck();
    const code = await runCheckShim({ pkgRoot, args: ['--skip-consumer'], check });
    expect(code).toBe(0);
    expect(calls).toEqual([
      { pkgRoot, consumer: CONSUMER, requiredFiles: ['LICENSE'], skipConsumer: true },
    ]);
  });

  it('runs every check without the flag', async () => {
    const { calls, check } = recordingCheck();
    expect(await runCheckShim({ pkgRoot: configured(), args: [], check })).toBe(0);
    expect(calls[0].skipConsumer).toBe(false);
  });

  it.each([[['--tarball', 'x.tgz']], [['--skip-consumer=yes']], [['extra']]])(
    'exits 2 on any other argument and runs nothing: %j',
    async (args) => {
      const { calls, check } = recordingCheck();
      const errors = [];
      const code = await runCheckShim({
        pkgRoot: configured(),
        args,
        check,
        error: (m) => errors.push(m),
      });
      expect(code).toBe(2);
      expect(calls).toEqual([]);
      expect(errors.join('\n')).toContain(SHIM_USAGE);
    },
  );

  it('fails when the guard fails', async () => {
    const { check } = recordingCheck(false);
    expect(await runCheckShim({ pkgRoot: configured(), args: [], check })).toBe(1);
  });

  it("runs the package's own check even when the guard fails, and fails on it", async () => {
    let ran = 0;
    const extraCheck = () => (ran++, false);
    expect(
      await runCheckShim({
        pkgRoot: configured(),
        args: [],
        check: recordingCheck(false).check,
        extraCheck,
      }),
    ).toBe(1);
    expect(
      await runCheckShim({
        pkgRoot: configured(),
        args: [],
        check: recordingCheck(true).check,
        extraCheck,
      }),
    ).toBe(1);
    expect(ran).toBe(2);
  });
});

describe.each(SHIMS)('%s', (shim) => {
  it('parses its arguments with runCheckShim: an unknown flag is a usage error', () => {
    const r = spawnSync(process.execPath, [`${REPO}${shim}`, '--nope'], { encoding: 'utf8' });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain(SHIM_USAGE);
  });

  it('runs the guard on its own package with --skip-consumer', () => {
    const r = spawnSync(process.execPath, [`${REPO}${shim}`, '--skip-consumer'], {
      encoding: 'utf8',
    });
    // Built or not, the guard ran on this package: never a usage error.
    expect(r.status).not.toBe(2);
    expect(r.stdout + r.stderr).toMatch(/passed the build checks|no built entry file/);
  });
});

describe('payment-gateway-client shim', () => {
  const testnet = loadHosts().apis['payment-gateway'].envs.testnet.url;
  const built = (url) => () => ({ defaultGateway: url, OpenAPI: { BASE: url } });
  const passing = () => true;

  it('fails when the packed default gateway is not the testnet host, even if the guard passes', async () => {
    const other = testnet.replace('testnet', 'mainnet');
    expect(await runClientShim({ args: [], check: passing, load: built(other) })).toBe(1);
  });

  it('passes when the guard passes and the packed default gateway is the testnet host', async () => {
    expect(await runClientShim({ args: [], check: passing, load: built(testnet) })).toBe(0);
  });

  it('passes --skip-consumer to the guard', async () => {
    const { calls, check } = recordingCheck();
    await runClientShim({ args: ['--skip-consumer'], check, load: built(testnet) });
    expect(calls[0].skipConsumer).toBe(true);
  });
});
