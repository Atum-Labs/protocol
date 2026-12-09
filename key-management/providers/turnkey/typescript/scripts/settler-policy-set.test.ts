import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

import { MERGED_EVM_FAMILIES, parseTransferWithAuthorizationTokens } from '../src/admin';
import { buildSettlerPolicySet, chainEntries } from './settler-policy-set';
import type { SettlerConfig } from './settler-policy-set';

const SELF = '0x1111111111111111111111111111111111111111';

describe('the settler example config through buildSettlerPolicySet', () => {
  it('emits one policy per merged EVM family and no per-chain copy of one', async () => {
    const cfg = parseYaml(
      fs.readFileSync(path.join(__dirname, 'config', 'settler-testnet.example.yaml'), 'utf8'),
    ) as SettlerConfig;
    cfg.transferWithAuthorizationTokens = parseTransferWithAuthorizationTokens(
      cfg.transferWithAuthorizationTokens,
      chainEntries(cfg.chains),
    );
    const names = (await buildSettlerPolicySet(cfg, SELF, undefined)).map((p) => p.policyName);
    for (const family of MERGED_EVM_FAMILIES) {
      expect(names).toContain(`${family} (evm)`);
      expect(names.filter((n) => n.startsWith(`${family} (eip155:`))).toEqual([]);
    }
    expect(names.filter((n) => n.startsWith('denyNoOpHash'))).toEqual(['denyNoOpHash']);
    expect(names).toHaveLength(31);
  });
});
