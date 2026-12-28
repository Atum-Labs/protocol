import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

// test-policies is a script: importing it runs main(). These run it the way an operator does,
// through tsx, with --dry-run, which builds no client, needs no credentials and sends nothing. The
// environment is built by hand so a developer's own credentials can't change what they observe.

const PACKAGE_ROOT = path.join(__dirname, '..');
const TSX = path.join(PACKAGE_ROOT, 'node_modules', '.bin', 'tsx');
const SCRIPT = path.join(__dirname, 'test-policies.ts');
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'turnkey-test-policies-'));
afterAll(() => fs.rmSync(SCRATCH, { recursive: true, force: true }));

// The sub-org's EVM address, which every probe signs with.
const SIGNER = '0xF39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const OWN = `did:pkh:eip155:1:${SIGNER.toLowerCase()}`;
const ANOTHER_ACCOUNT = 'did:pkh:eip155:8453:0x000000000000000000000000000000000000c0de';
const AUTH = 'did:web:auth.example';

let configs = 0;

/** The session sign-in blocks: the deprecated version 1 form and the EthereumEip712Signature2021 form. */
type SessionBlock = 'sessionPresentation' | 'sessionPresentationEip712';

/** Dry-runs test-policies against a sender config listing `holders` in its `block` session block. */
function dryRun(holders: string[], block: SessionBlock = 'sessionPresentation') {
  const config = path.join(SCRATCH, `sender-${++configs}.yaml`);
  // YAML is a superset of JSON, so the script reads this as it reads an authored config.
  fs.writeFileSync(
    config,
    JSON.stringify({
      type: 'sender',
      chains: { Ethereum: { kind: 'evm', chainId: 'eip155:11155111' } },
      senderExtras: { [block]: { expectedDomain: AUTH, holders } },
    }),
  );
  return spawnSync(
    TSX,
    [SCRIPT, '--config', config, '--sub-org', 'sub-org-id', '--evm-address', SIGNER, '--dry-run'],
    {
      cwd: PACKAGE_ROOT,
      env: { PATH: process.env.PATH ?? '', HOME: SCRATCH },
      encoding: 'utf8',
      timeout: 60_000,
    },
  );
}

describe('turnkey:test-policies session holders', { timeout: 120_000 }, () => {
  // The verifier binds the signer to the holder, so an ALLOW probe for another account would
  // certify a sign-in that is refused every time. The run stops before it prints a single case.
  it('refuses a session holder that is not the signing key, in a dry run too', () => {
    for (const holders of [[ANOTHER_ACCOUNT], [OWN, ANOTHER_ACCOUNT]]) {
      const run = dryRun(holders);
      expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(1);
      expect(run.stderr).toMatch(/test-policies failed: Error: sessionPresentation\.holders name/);
      expect(run.stdout).not.toContain('policy test');
      expect(run.stdout).not.toContain('Sender session presentation as');
    }
  });

  // The same holds for the EthereumEip712Signature2021 block, whose rows have their own check.
  it('refuses a session holder that is not the signing key in the EthereumEip712Signature2021 block', () => {
    for (const holders of [[ANOTHER_ACCOUNT], [OWN, ANOTHER_ACCOUNT]]) {
      const run = dryRun(holders, 'sessionPresentationEip712');
      expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(1);
      expect(run.stderr).toMatch(/test-policies failed: Error: sessionPresentationEip712\.holders name/);
      expect(run.stdout).not.toContain('policy test');
      expect(run.stdout).not.toContain('Sender EIP-712 session presentation as');
    }
  });

  it("probes the signing key's own account in the EthereumEip712Signature2021 block", () => {
    const onBase = `did:pkh:eip155:8453:${SIGNER}`;
    const run = dryRun([OWN, onBase], 'sessionPresentationEip712');
    expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);
    for (const holder of [OWN, onBase]) {
      expect(run.stdout).toContain(
        `[ALLOW] Sender EIP-712 session presentation as ${holder} at ${AUTH} (positive control; pin full)`,
      );
    }
  });

  it("probes the signing key's own account, on any chain and in any case", () => {
    const onBase = `did:pkh:eip155:8453:${SIGNER}`;
    const run = dryRun([OWN, onBase]);
    expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);
    for (const holder of [OWN, onBase]) {
      expect(run.stdout).toContain(
        `[ALLOW] Sender session presentation as ${holder} at ${AUTH} (positive control)`,
      );
    }
  });
});
