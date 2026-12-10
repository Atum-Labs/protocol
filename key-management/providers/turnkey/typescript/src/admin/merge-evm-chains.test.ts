import { describe, expect, it } from 'vitest';

import type { SigningPolicy } from '@atum-labs/km-core';

import { buildExtrasPolicies } from './extras-policies';
import { mergeEvmChainPolicies, splitTopLevelAnd } from './merge-evm-chains';
import { buildDenyApproveToNonAllowedSpenderEvm, derivePoliciesFromAllowlist } from './policies';
import type { PolicyDefinition } from './policies';
import { buildAllowTransferWithAuthorizationPolicy } from './settler-policies';

const SELF = '0xe85c89453dd46c95909a0a15e265f9b84a6378d6';
const ALLOW: SigningPolicy = {
  requireChainIdMatch: true,
  maxNativeValue: '0',
  allowedTo: ['0x1111111111111111111111111111111111111111'],
};
const CHAINS = ['eip155:1', 'eip155:10', 'eip155:42161'];
const RECIPIENT = '0x40c5000000000000000000000000000000000aa9';
const SPENDER = '2222222222222222222222222222222222222222';
const TOKEN = (n: number) => `${String(n).padStart(40, 'a')}`;

async function settlerLikeSet(): Promise<PolicyDefinition[]> {
  const out: PolicyDefinition[] = [];
  for (const chainId of CHAINS) {
    out.push(...derivePoliciesFromAllowlist(ALLOW, 'evm', { chainId, selfAddress: SELF }));
  }
  out.push(...derivePoliciesFromAllowlist({ ...ALLOW, allowedTo: ['TQ5NMqJjhpQGK7YJbESKtNCo86PJ89ujio'] }, 'tron', { chainId: 'tron:mainnet' }));
  CHAINS.forEach((chainId, i) =>
    out.push(
      buildDenyApproveToNonAllowedSpenderEvm({
        chainId,
        tokenContractsHex: [TOKEN(i + 1)],
        allowedSpendersHex: [SPENDER],
      }),
    ),
  );
  out.push(
    ...(await buildExtrasPolicies(
      {
        allowedErc20Recipients: { Ethereum: [RECIPIENT], Optimism: [RECIPIENT], Arbitrum: [RECIPIENT] },
        evmCaps: {
          Ethereum: { maxGasLimit: 3000000, maxFeePerGasWei: '200000000000' },
          Optimism: { maxGasLimit: 3000000, maxFeePerGasWei: '1000000000' },
          Arbitrum: { maxGasLimit: 50000000, maxFeePerGasWei: '1000000000' },
        },
      },
      {
        chainKeyToChainId: { Ethereum: 'eip155:1', Optimism: 'eip155:10', Arbitrum: 'eip155:42161' },
        solanaMintsByChainKey: {},
      },
    )),
  );
  CHAINS.forEach((chainId, i) =>
    out.push(
      buildAllowTransferWithAuthorizationPolicy({
        chain: { key: `c${i}`, kind: 'evm', chainId },
        tokens: [`0x${TOKEN(i + 1)}`],
        from: SELF,
      }),
    ),
  );
  // denyNoOpHash is one name on every chain; apply-policies dedupes it before merging.
  const seen = new Set<string>();
  return out.filter((p) => (p.policyName === 'denyNoOpHash' ? !seen.has(p.policyName) && seen.add(p.policyName) : true));
}

const byName = (ps: PolicyDefinition[], name: string) => {
  const p = ps.find((x) => x.policyName === name);
  if (!p) throw new Error(`no ${name} in ${ps.map((x) => x.policyName).join(', ')}`);
  return p;
};

describe('mergeEvmChainPolicies', () => {
  it('folds every listed per-chain family into one policy and leaves the rest alone', async () => {
    const before = await settlerLikeSet();
    const after = mergeEvmChainPolicies(before);
    expect(after.map((p) => p.policyName).sort()).toEqual(
      [
        'allowSelfSendNonceBurn (evm)',
        'allowTransferWithAuthorizationTypedData (evm)',
        'allowedErc20Recipients/transfer (evm)',
        'allowedErc20Recipients/transferFrom (evm)',
        'allowedTo (eip155:1)',
        'allowedTo (eip155:10)',
        'allowedTo (eip155:42161)',
        'allowedTo (tron:mainnet)',
        'denyApproveToNonAllowedSpender (evm)',
        'denyNoOpHash',
        'maxFeePerGasWei (evm)',
        'maxGasLimit (evm)',
        'maxNativeValue (evm)',
        'maxNativeValue (tron:mainnet)',
      ].sort(),
    );
    // Policies outside the families come through unchanged.
    for (const p of after.filter((x) => !x.policyName.endsWith('(evm)'))) {
      expect(before).toContainEqual(p);
    }
  });

  it('ORs the chain clause where the rest of the condition is the same on every chain', async () => {
    const after = mergeEvmChainPolicies(await settlerLikeSet());
    expect(byName(after, 'maxNativeValue (evm)')).toMatchObject({
      effect: 'EFFECT_DENY',
      condition:
        "activity.type == 'ACTIVITY_TYPE_SIGN_TRANSACTION_V2' && " +
        '(eth.tx.chain_id == 1 || eth.tx.chain_id == 10 || eth.tx.chain_id == 42161) && eth.tx.value > 0',
      supersedes: ['maxNativeValue (eip155:1)', 'maxNativeValue (eip155:10)', 'maxNativeValue (eip155:42161)'],
    });
    expect(byName(after, 'allowSelfSendNonceBurn (evm)').condition).toBe(
      "activity.type == 'ACTIVITY_TYPE_SIGN_TRANSACTION_V2' && " +
        '(eth.tx.chain_id == 1 || eth.tx.chain_id == 10 || eth.tx.chain_id == 42161) && ' +
        `eth.tx.type == 'TYPE_2' && eth.tx.to == '${SELF}' && eth.tx.value == 0 && eth.tx.gas == 21000`,
    );
  });

  it('keeps a disjunct per value where chains differ, each bound to its own chains', async () => {
    const after = mergeEvmChainPolicies(await settlerLikeSet());
    expect(byName(after, 'maxGasLimit (evm)').condition).toBe(
      "activity.type == 'ACTIVITY_TYPE_SIGN_TRANSACTION_V2' && (" +
        '((eth.tx.chain_id == 1 || eth.tx.chain_id == 10) && eth.tx.gas > 3000000) || ' +
        '(eth.tx.chain_id == 42161 && eth.tx.gas > 50000000))',
    );
    expect(byName(after, 'maxFeePerGasWei (evm)').condition).toBe(
      "activity.type == 'ACTIVITY_TYPE_SIGN_TRANSACTION_V2' && (" +
        '(eth.tx.chain_id == 1 && (eth.tx.max_fee_per_gas > 200000000000 || eth.tx.gas_price > 200000000000)) || ' +
        '((eth.tx.chain_id == 10 || eth.tx.chain_id == 42161) && (eth.tx.max_fee_per_gas > 1000000000 || eth.tx.gas_price > 1000000000)))',
    );
  });

  it('never lets one chain\'s token list apply on another chain', async () => {
    const after = mergeEvmChainPolicies(await settlerLikeSet());
    const approve = byName(after, 'denyApproveToNonAllowedSpender (evm)').condition;
    CHAINS.forEach((chainId, i) => {
      const id = chainId.split(':')[1];
      expect(approve).toContain(
        `(eth.tx.chain_id == ${id} && (eth.tx.data[0..10] == '0x095ea7b3' || eth.tx.data[0..10] == '0x39509351' || ` +
          `eth.tx.data[0..10] == '0xd73dd623' || eth.tx.data[0..10] == '0xcae9ca51') && ` +
          `eth.tx.to in ['0x${TOKEN(i + 1)}'] && !(eth.tx.data[34..74] in ['${SPENDER}']))`,
      );
    });
    const eip3009 = byName(after, 'allowTransferWithAuthorizationTypedData (evm)').condition;
    CHAINS.forEach((chainId, i) => {
      expect(eip3009).toContain(
        `(eth.eip_712.domain.verifying_contract in ['0x${TOKEN(i + 1)}'] && eth.eip_712.domain.chain_id == ${chainId.split(':')[1]} && `,
      );
    });
  });

  it.each([
    ['slices', 'eth.tx.data[34..74]', 'eth.tx.data[34..80]'],
    ['fields', 'eth.tx.gas > 1', 'eth.tx.value > 1'],
  ])('refuses members that differ in %s, which would error the merged policy on every chain', (_k, a, b) => {
    expect(() =>
      mergeEvmChainPolicies([
        { policyName: 'maxGasLimit (eip155:1)', effect: 'EFFECT_DENY', condition: `eth.tx.chain_id == 1 && ${a}` },
        { policyName: 'maxGasLimit (eip155:2)', effect: 'EFFECT_DENY', condition: `eth.tx.chain_id == 2 && ${b}` },
      ]),
    ).toThrow(/differ in calldata slices or fields/);
  });

  it('refuses a member whose chain_id clause names another chain than its name', () => {
    expect(() =>
      mergeEvmChainPolicies([
        { policyName: 'maxGasLimit (eip155:1)', effect: 'EFFECT_DENY', condition: 'eth.tx.chain_id == 10' },
      ]),
    ).toThrow(/names 10, not the chain in its name/);
  });

  it('takes the place of the first member, so the order of the set is stable', async () => {
    const before = await settlerLikeSet();
    const after = mergeEvmChainPolicies(before);
    const firstMember = before.findIndex((p) => p.policyName.startsWith('maxNativeValue (eip155:'));
    const precedingNames = before.slice(0, firstMember).map((p) => p.policyName.replace(/ \(eip155:\d+\)$/, ''));
    const mergedAt = after.findIndex((p) => p.policyName === 'maxNativeValue (evm)');
    expect(after.slice(0, mergedAt).every((p) => precedingNames.some((n) => p.policyName.startsWith(n)))).toBe(true);
  });

  it('renames a single-chain family too, so adding a chain later is a drift, not a rename', () => {
    const one = derivePoliciesFromAllowlist(ALLOW, 'evm', { chainId: 'eip155:8453', selfAddress: SELF });
    const merged = mergeEvmChainPolicies(one);
    expect(byName(merged, 'maxNativeValue (evm)').condition).toBe(
      "activity.type == 'ACTIVITY_TYPE_SIGN_TRANSACTION_V2' && eth.tx.chain_id == 8453 && eth.tx.value > 0",
    );
  });

  it('refuses a member with no chain clause, which would apply on every chain', () => {
    expect(() =>
      mergeEvmChainPolicies([
        { policyName: 'maxGasLimit (eip155:1)', effect: 'EFFECT_DENY', condition: 'a == 1 && eth.tx.gas > 1' },
      ]),
    ).toThrow(/exactly one top-level chain_id clause/);
  });

  it('keeps a double-quoted && inside its clause', () => {
    expect(splitTopLevelAnd('a == "x && y" && b')).toEqual(['a == "x && y"', 'b']);
  });

  it('refuses members that differ in effect', () => {
    expect(() =>
      mergeEvmChainPolicies([
        { policyName: 'maxGasLimit (eip155:1)', effect: 'EFFECT_DENY', condition: 'eth.tx.chain_id == 1' },
        { policyName: 'maxGasLimit (eip155:2)', effect: 'EFFECT_ALLOW', condition: 'eth.tx.chain_id == 2' },
      ]),
    ).toThrow(/differ in effect or consensus/);
  });

  it('refuses members that differ in consensus, and keeps a shared one', () => {
    const member = (chain: number, consensus?: string): PolicyDefinition => ({
      policyName: `maxGasLimit (eip155:${chain})`,
      effect: 'EFFECT_DENY',
      condition: `eth.tx.chain_id == ${chain}`,
      ...(consensus ? { consensus } : {}),
    });
    const c = 'approvers.any(u, u.id == "1")';
    expect(() => mergeEvmChainPolicies([member(1, c), member(2)])).toThrow(/differ in effect or consensus/);
    expect(mergeEvmChainPolicies([member(1, c), member(2, c)])[0]!.consensus).toBe(c);
  });
});

describe('splitTopLevelAnd', () => {
  it('splits only outside parentheses, brackets and strings', () => {
    expect(splitTopLevelAnd("a == 1 && (b || c && d) && x in ['&&', ')'] && e")).toEqual([
      'a == 1',
      '(b || c && d)',
      "x in ['&&', ')']",
      'e',
    ]);
  });

  it('refuses unbalanced input', () => {
    expect(() => splitTopLevelAnd('(a && b')).toThrow(/Unbalanced/);
    expect(() => splitTopLevelAnd("a == 'x")).toThrow(/Unbalanced/);
    expect(() => splitTopLevelAnd('a && && b')).toThrow(/Empty clause/);
    expect(() => splitTopLevelAnd('a && b || c')).toThrow(/Top-level \|\|/);
    expect(() => splitTopLevelAnd(') && (')).toThrow(/Unbalanced/);
    expect(() => splitTopLevelAnd('a == "x')).toThrow(/Unbalanced/);
  });
});
